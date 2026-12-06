import { assert, describe, it } from "@effect/vitest";

import {
  L3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  L3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  L3_CODE_ORCHESTRATION_INSTRUCTIONS,
  l3AcpPromptWithInstructions,
  l3OrchestrationPrompt,
  l3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("L3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of [
      "`device_list`",
      "`device_open`",
      "`agent-device`",
      "ssh",
      "`hostId`",
      "`deviceId`",
    ]) {
      assert.include(L3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    // device_open rejects `id`, which is only device_list's field for the device.
    assert.notInclude(L3_CODE_DEVICE_TOOL_INSTRUCTIONS, "`id`");
    assert.notInclude(L3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__l3-code__device_list,mcp__l3-code__device_open,mcp__l3-code__device_screenshot,mcp__l3-code__device_close`.";
    assert.include(L3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      L3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      L3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      L3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      L3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(l3OrchestrationSystemPrompt(true, true), L3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(l3OrchestrationSystemPrompt(true, false), "## L3 Code devices");
    assert.isUndefined(l3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      l3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasL3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), L3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## L3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      l3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasL3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), L3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), L3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      l3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasL3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), L3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasL3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = l3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, L3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      l3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(l3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## L3 Code devices");
    const withProxy = l3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(l3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
