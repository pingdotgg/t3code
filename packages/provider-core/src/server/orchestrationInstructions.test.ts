import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it("lists typed delegate roles in every variant and routes native only when allowed", () => {
    const ROLE_BULLET = "delegate_task({ task, title, role })";
    const ROLE_ENTRIES = [
      "  - `explorer`: read-only codebase search, tracing, and discovery",
      "  - `implementer`: writing code, editing files, and implementing changes",
      "  - `verifier`: running tests, builds, linters, and checking runtime behavior",
      "  - `reviewer`: code review, diff audits, and finding bugs or regressions",
      "  - `advisor`: architecture, design trade-offs, and planning without editing files",
    ];
    const PREFER_ROLES = "Prefer `role` over an explicit `target`";
    const NO_NATIVE = "Never use built-in/native subagent tools";
    const NATIVE = "use your native tool";
    const assertRoles = (text: string) => {
      assert.include(text, ROLE_BULLET);
      for (const entry of ROLE_ENTRIES) {
        assert.include(text, entry);
      }
    };
    const assertNativeRouting = (text: string) => {
      assert.include(text, NATIVE);
      assert.notInclude(text, NO_NATIVE);
      assert.notInclude(text, PREFER_ROLES);
    };
    const assertForcedRouting = (text: string, preferRoles: boolean) => {
      assert.include(text, NO_NATIVE);
      assert.notInclude(text, NATIVE);
      assert.equal(text.includes(PREFER_ROLES), preferRoles);
    };

    const withTarget = t3CodeOrchestrationSections(true).join("\n");
    assertRoles(withTarget);
    assert.include(withTarget, 'isolation:"worktree"');
    assert.include(withTarget, "Settings go in `target.options`");
    assert.include(withTarget, "not needed when delegating by `role` or default target alone");
    assertForcedRouting(withTarget, true);

    const withoutTarget = t3CodeOrchestrationSections(false).join("\n");
    assertRoles(withoutTarget);
    assertNativeRouting(withoutTarget);

    const withoutNative = t3CodeOrchestrationSections(false, undefined, {
      nativeSubagents: false,
    }).join("\n");
    assertRoles(withoutNative);
    assertForcedRouting(withoutNative, false);

    const withThemeRouting = t3CodeOrchestrationSections(false, undefined, {
      themeRouting: true,
    }).join("\n");
    assert.include(withThemeRouting, "`t3_theme_read`");
    assert.notInclude(withoutTarget, "`t3_theme_read`");

    // System prompt: default and configured variants.
    const defaultSystem = t3OrchestrationSystemPrompt(true, false, false) ?? "";
    assertRoles(defaultSystem);
    assertNativeRouting(defaultSystem);
    const configuredSystem = t3OrchestrationSystemPrompt(true, false, false, true) ?? "";
    assertRoles(configuredSystem);
    assertForcedRouting(configuredSystem, true);

    // Prompt-injection path: default and configured variants.
    const promptWith = (configuredDelegationTarget: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Review.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: false,
        configuredDelegationTarget,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      });
    const defaultPrompt = promptWith(false);
    assertRoles(defaultPrompt);
    assertNativeRouting(defaultPrompt);
    const configuredPrompt = promptWith(true);
    assertRoles(configuredPrompt);
    assertForcedRouting(configuredPrompt, true);

    // ACP instructions: default and configured variants.
    const acpWith = (configuredDelegationTarget: boolean) =>
      t3AcpPromptWithInstructions({
        prompt: "Delegate review.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
          configuredDelegationTarget,
        },
      });
    const defaultAcp = acpWith(false);
    assertRoles(defaultAcp);
    assertNativeRouting(defaultAcp);
    const configuredAcp = acpWith(true);
    assertRoles(configuredAcp);
    assertForcedRouting(configuredAcp, true);
  });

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

    // Blank providerInstructions must not leave trailing blank lines inside the instruction block.
    const blankProviderRun = t3OrchestrationPrompt({
      prompt: "Check the login screen.",
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      providerInstructions: "   ",
    });
    assert.equal(
      blankProviderRun,
      `<t3_code_orchestration_instructions>${T3_CODE_DEVICE_TOOL_INSTRUCTIONS.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\nCheck the login screen.\n</user_request>`,
    );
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
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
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

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });

  it("re-emits ACP instructions when configuredDelegationTarget toggles mid-thread", () => {
    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      configuredDelegationTarget: false,
    } as const;
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Unchanged.",
        state: baseState,
        previousState: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
      }),
      "Unchanged.",
    );

    const enabled = t3AcpPromptWithInstructions({
      prompt: "Delegate review.",
      state: { ...baseState, configuredDelegationTarget: true },
      previousState: baseState,
    });
    assert.include(enabled, "<t3_code_instructions>");
    assert.include(enabled, "Prefer `role` over an explicit `target`");

    const disabled = t3AcpPromptWithInstructions({
      prompt: "Back to parent model.",
      state: baseState,
      previousState: { ...baseState, configuredDelegationTarget: true },
    });
    assert.include(disabled, "<t3_code_instructions>");
    assert.notInclude(disabled, "Prefer `role` over an explicit `target`");
    assert.include(disabled, "use your native tool");
  });

  it("lists custom roles with descriptions, omits disabled built-in roles, and handles empty role lists", () => {
    const custom = t3CodeOrchestrationInstructions(true, [
      { id: "implementer", description: "writing code and edits" },
      { id: "reviewer", description: "auditing diffs" },
      { id: "security", description: null },
    ]);
    assert.include(custom, "  - `implementer`: writing code and edits");
    assert.include(custom, "  - `reviewer`: auditing diffs");
    assert.include(custom, "  - `security`");
    assert.notInclude(custom, "`security`:");
    assert.notInclude(custom, "`explorer`");

    const none = t3CodeOrchestrationInstructions(false, []);
    assert.include(none, "delegate_task({ task, title })");
    assert.notInclude(none, "pick a typed `role`:");

    const configuredNone = t3CodeOrchestrationInstructions(true, []);
    assert.include(configuredNone, "delegate_task({ task, title })");
    assert.include(
      configuredNone,
      "omit `target` unless the user asks for a specific provider, model, or `target.options`",
    );
    assert.notInclude(configuredNone, "pick a typed `role`:");

    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      delegateRoles: [
        { id: "implementer", description: "writing code" },
        { id: "reviewer", description: "auditing diffs" },
      ],
    } as const;
    const updated = t3AcpPromptWithInstructions({
      prompt: "Run security audit.",
      state: {
        ...baseState,
        delegateRoles: [
          ...baseState.delegateRoles,
          { id: "security", description: "audit auth boundaries" },
        ],
      },
      previousState: baseState,
    });
    assert.include(updated, "<t3_code_instructions>");
    assert.include(updated, "  - `security`: audit auth boundaries");

    const descUpdated = t3AcpPromptWithInstructions({
      prompt: "Review with updated description.",
      state: {
        ...baseState,
        delegateRoles: [
          { id: "implementer", description: "writing code" },
          { id: "reviewer", description: "deep security & regression audits" },
        ],
      },
      previousState: baseState,
    });
    assert.include(descUpdated, "<t3_code_instructions>");
    assert.include(descUpdated, "deep security & regression audits");
  });

  it("keeps every role id discoverable when descriptions overflow the role budget", () => {
    const roles = Array.from({ length: 6 }, (_, index) => ({
      id: `role-${index}`,
      description: "x".repeat(160),
    }));
    const instructions = t3CodeOrchestrationInstructions(false, roles);
    const [delegationSection] = t3CodeOrchestrationSections(false, roles);
    for (const role of roles) assert.include(instructions, `  - \`${role.id}\``);
    assert.include(instructions, "  - `role-0`: ");
    assert.notInclude(instructions, "(+1 more)");
    assert.isBelow(new TextEncoder().encode(delegationSection!).byteLength, 4_000);
  });
});
