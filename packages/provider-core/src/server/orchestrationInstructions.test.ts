import { assert, describe, it } from "@effect/vitest";
import { hubOpenUiInstructionSections } from "@t3tools/openui/prompt";

import {
  mayContainT3PromptInstructions,
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpInstructions,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 Studio routing", () => {
  it("reaches only agents of a server with Studio on", () => {
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "studio_open_app");
    assert.include(t3CodeOrchestrationInstructions({ studioRouting: true }), "studio_open_app");
  });
});

describe("T3 rich answers (OpenUI)", () => {
  const RICH_ANSWERS = "## Rich answers (OpenUI)";
  const acpState = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasDeviceTools: false,
    hasBrowserTools: false,
  } as const;
  const orchestrationInput = {
    prompt: "Compare the three options.",
    hasT3Mcp: true,
    hasDeviceTools: false,
    hasBrowserTools: false,
    orchestrationDelivered: false,
    deviceInstructionsDelivered: false,
    browserInstructionsDelivered: false,
  } as const;

  it("leaves every instruction untouched while the setting is off", () => {
    assert.equal(
      t3CodeOrchestrationInstructions({ openUiRouting: false }),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.deepEqual(
      t3CodeOrchestrationSections(true, { openUiRouting: false }),
      t3CodeOrchestrationSections(true),
    );
    assert.equal(
      t3OrchestrationSystemPrompt(true, true, true, false),
      t3OrchestrationSystemPrompt(true, true, true),
    );
    assert.equal(
      t3OrchestrationPrompt({ ...orchestrationInput, openUi: false }),
      t3OrchestrationPrompt(orchestrationInput),
    );
    assert.include(t3AcpInstructions(acpState), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    for (const text of [
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      t3OrchestrationSystemPrompt(true, true, true) ?? "",
      t3OrchestrationPrompt(orchestrationInput),
      t3AcpInstructions(acpState),
      t3AcpPromptWithInstructions({ prompt: "Hi.", state: acpState }),
    ]) {
      assert.notInclude(text, RICH_ANSWERS);
      assert.notInclude(text, "openui-lang");
    }
  });

  it("adds both sections as their own entries, each under Codex's 4,000-byte cap", () => {
    const off = t3CodeOrchestrationSections(true);
    const on = t3CodeOrchestrationSections(true, { openUiRouting: true });
    assert.deepEqual(on.slice(0, off.length), off);
    assert.deepEqual(on.slice(off.length), hubOpenUiInstructionSections());
    assert.lengthOf(on.slice(off.length), 2);
    for (const section of on.slice(off.length)) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
    }
    assert.include(t3CodeOrchestrationInstructions({ openUiRouting: true }), RICH_ANSWERS);
    assert.include(t3OrchestrationSystemPrompt(true, false, false, true), RICH_ANSWERS);
    assert.isUndefined(t3OrchestrationSystemPrompt(false, false, false, true));
  });

  it("follows the setting for ACP agents in both directions", () => {
    const on = { ...acpState, openUi: true } as const;
    assert.include(t3AcpInstructions(on), RICH_ANSWERS);
    assert.include(t3AcpPromptWithInstructions({ prompt: "Hi.", state: on }), RICH_ANSWERS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state: on, previousState: on }),
      "Again.",
    );
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Now on.", state: on, previousState: acpState }),
      RICH_ANSWERS,
    );
    const turnedOff = t3AcpPromptWithInstructions({
      prompt: "Now off.",
      state: acpState,
      previousState: on,
    });
    assert.include(turnedOff, "<t3_code_instructions>");
    assert.notInclude(turnedOff, RICH_ANSWERS);
  });

  it("reaches Cursor with the orchestration text, or once when turned on mid-conversation", () => {
    const first = t3OrchestrationPrompt({ ...orchestrationInput, openUi: true });
    assert.include(first, RICH_ANSWERS);
    assert.include(first, "## T3 Code orchestration");

    const late = t3OrchestrationPrompt({
      ...orchestrationInput,
      orchestrationDelivered: true,
      openUi: true,
      openUiInstructionsDelivered: false,
    });
    assert.include(late, RICH_ANSWERS);
    assert.notInclude(late, "## T3 Code orchestration");

    assert.equal(
      t3OrchestrationPrompt({
        ...orchestrationInput,
        orchestrationDelivered: true,
        openUi: true,
        openUiInstructionsDelivered: true,
      }),
      orchestrationInput.prompt,
    );
  });

  it("strips the sections, and the block inside them, from a displayed prompt", () => {
    const state = { ...acpState, openUi: true } as const;
    const wrapped = t3AcpPromptWithInstructions({ prompt: "Compare them.", state });
    assert.include(wrapped, "```openui-lang");
    assert.equal(stripT3PromptInstructions(wrapped), "Compare them.");
    assert.isTrue(mayContainT3PromptInstructions(wrapped));
    // A display cut can end inside the example block.
    assert.isTrue(mayContainT3PromptInstructions(wrapped.slice(0, 1_200)));

    for (const delivered of [false, true]) {
      const cursor = t3OrchestrationPrompt({
        ...orchestrationInput,
        orchestrationDelivered: delivered,
        openUi: true,
      });
      assert.include(cursor, "```openui-lang");
      assert.equal(stripT3PromptInstructions(cursor), "Compare the three options.");
    }

    const quoted = `Why does this say Rich answers?\n${wrapped}`;
    assert.equal(stripT3PromptInstructions(quoted), quoted);
  });
});

describe("T3 design catalog routing", () => {
  it("reaches only agents of a server with the design catalog on", () => {
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "designcatalog_find_patterns");
    assert.include(
      t3CodeOrchestrationInstructions({ designCatalogRouting: true }),
      "designcatalog_find_patterns",
    );
  });
});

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
});
