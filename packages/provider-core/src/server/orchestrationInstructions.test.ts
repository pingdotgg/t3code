import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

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
});

describe("T3 orchestration instructions with device approval", () => {
  const passwordSudo =
    'A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Sudo: if `sudo -n <cmd>` needs a password, use `delivery: "file"` and run `sudo -S -p \'\' <cmd> < "$file"`; the password takes stdin, so give other input as a file argument. Asked only to schedule: `schedule_task` without running its prompt.';

  it("keep the password-based sudo recipe when device approval is off", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, passwordSudo);
    assert.equal(t3CodeOrchestrationInstructions(), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.equal(t3CodeOrchestrationInstructions(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.deepEqual(
      t3CodeOrchestrationSections(true, { deviceApproval: false }),
      t3CodeOrchestrationSections(),
    );
    assert.equal(
      t3OrchestrationSystemPrompt(true, true, false),
      t3OrchestrationSystemPrompt(true, true, false, false),
    );
  });

  it("drop only the password-based sudo recipe when device approval is on", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
    } as const;
    const outputs = [
      t3CodeOrchestrationInstructions(true),
      t3CodeOrchestrationSections(false, { deviceApproval: true }).join("\n\n"),
      t3OrchestrationSystemPrompt(true, true, true, true)!,
      t3OrchestrationPrompt({
        prompt: "Install it.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        hasBrowserTools: false,
        browserInstructionsDelivered: false,
        deviceApproval: true,
      }),
      t3AcpPromptWithInstructions({
        prompt: "Install it.",
        state: { ...state, deviceApproval: true },
      }),
    ];
    for (const output of outputs) {
      assert.notInclude(output, "sudo -S");
      assert.notInclude(output, "sudo password");
      assert.include(
        output,
        "A login, token, PIN or pairing code only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Asked only to schedule: `schedule_task` without running its prompt.",
      );
    }
    assert.equal(
      t3CodeOrchestrationInstructions(true),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS.replace(
        passwordSudo,
        "A login, token, PIN or pairing code only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Asked only to schedule: `schedule_task` without running its prompt.",
      ),
    );
  });

  it("reach ACP agents again when device approval changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    assert.notEqual(
      t3AcpPromptWithInstructions({
        prompt: "Install it.",
        state: { ...state, deviceApproval: true },
        previousState: { ...state, deviceApproval: false },
      }),
      "Install it.",
    );
  });

  it("tell subagents only the top-level thread is user-facing and keep sections under 4,000 bytes", () => {
    const sections = t3CodeOrchestrationSections(true, { deviceApproval: true });
    assert.include(
      sections[0],
      "Only the top-level thread is user-facing: never call `html_render` (return file paths or data to your parent).",
    );
    for (const section of sections) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
    }
  });
});
