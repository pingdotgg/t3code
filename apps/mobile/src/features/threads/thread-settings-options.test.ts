import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import {
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderOptionDescriptor,
  type RuntimeMode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
  resolveReasoningEffortOption,
  withImplicitFastModeSelection,
} from "../../lib/providerOptions";
import {
  RUNTIME_MODE_CHOICES,
  resolveNewThreadRuntimeMode,
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
} from "./thread-settings-options";

const policy = (organization: string, maxRuntimeMode?: RuntimeMode): ManagedPolicySummary => ({
  organization,
  lockedSettings: [],
  ...(maxRuntimeMode === undefined ? {} : { limits: { maxRuntimeMode } }),
});

describe("managed runtime mode limits", () => {
  it("disables modes above the strictest target's ceiling with that target's reason", () => {
    const choices = withManagedRuntimeModeLimits(RUNTIME_MODE_CHOICES, [
      policy("Wide Corp", "auto"),
      undefined,
      policy("Narrow Corp", "auto-accept-edits"),
    ]);

    expect(choices.map((choice) => [choice.mode, choice.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "Narrow Corp limits threads to Auto-accept edits."],
      ["full-access", "Wide Corp limits threads to Auto."],
    ]);
  });

  it("drops a new thread's draft mode above the ceiling for the default", () => {
    const capped = policy("Corp", "auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("approval-required", "auto", capped)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", undefined)).toBe("full-access");
  });
});

const effortDescriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "ultrathink", label: "Ultrathink" },
    { id: "ultracode", label: "Ultracode" },
  ],
  currentValue: "high",
  promptInjectedValues: ["ultrathink"],
};

describe("runtime choices when switching models", () => {
  it("keeps supported modes and falls back to supervised when auto is unavailable", () => {
    const choices = runtimeModeChoicesForSupportedModes([
      "approval-required",
      "auto-accept-edits",
      "full-access",
    ]);
    expect(compatibleRuntimeModeForChoices("auto", choices)).toBe("approval-required");
    expect(compatibleRuntimeModeForChoices("full-access", choices)).toBe("full-access");
  });
});

describe("fast mode switch", () => {
  // regression: #29729 Cursor reports Fast on by default, but its picker shows an unset fastMode as off
  it("shows an unset fast mode as off, saves it as off and turns it on when toggled", () => {
    const capabilities = {
      optionDescriptors: [
        { id: "fastMode", label: "Fast", type: "boolean", currentValue: true } as const,
      ],
    };
    const selection = { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" };
    const descriptors = resolveProviderOptionDescriptors({ capabilities, selections: undefined });
    const shown = descriptors.find((descriptor) => descriptor.id === "fastMode")?.currentValue;

    expect({
      shown,
      saved: withImplicitFastModeSelection(selection, [
        { instanceId: selection.instanceId, models: [{ slug: selection.model, capabilities }] },
      ]).options,
      afterToggle: applyProviderOptionSelection(descriptors, { id: "fastMode", value: !shown }),
    }).toEqual({
      shown: false,
      saved: [{ id: "fastMode", value: false }],
      afterToggle: [{ id: "fastMode", value: true }],
    });
  });
});

describe("prompt-controlled reasoning", () => {
  it("removes the prefix when choosing a regular effort and saves Ultracode as an option", () => {
    const descriptors = [effortDescriptor];
    const prompt = "Ultrathink:\nsolve it";
    expect(
      getTraitSelectChange(
        { ...getPromptControlledTraits(descriptors, prompt), descriptors },
        effortDescriptor,
        prompt,
        "ultracode",
      ),
    ).toEqual({ prompt: "solve it", modelOptions: [{ id: "effort", value: "ultracode" }] });
  });
});

describe("composer reasoning effort control", () => {
  const selection = {
    instanceId: ProviderInstanceId.make("codex-work"),
    model: "gpt-6.3-astra",
    options: [
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
    ],
  };

  it("hides when the model has no selectable reasoning effort", () => {
    expect(
      resolveReasoningEffortOption({
        capabilities: null,
        selection,
        prompt: "",
      }),
    ).toBeNull();
    expect(
      resolveReasoningEffortOption({
        capabilities: {
          optionDescriptors: [
            { id: "fastMode", label: "Fast", type: "boolean", currentValue: true },
            { id: "thinking", label: "Thinking", type: "boolean", currentValue: true },
          ],
        },
        selection,
        prompt: "",
      }),
    ).toBeNull();
    expect(
      resolveReasoningEffortOption({
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [{ id: "ultrathink", label: "Ultrathink" }],
              promptInjectedValues: ["ultrathink"],
            },
          ],
        },
        selection,
        prompt: "",
      }),
    ).toBeNull();
  });

  it("changes reasoning effort while preserving other options and draft text", () => {
    const resolved = resolveReasoningEffortOption({
      capabilities: {
        optionDescriptors: [
          effortDescriptor,
          { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
        ],
      },
      selection,
      prompt: "Keep my draft",
    });

    expect(resolved?.label).toBe("High");
    expect(resolved?.choices.map((choice) => choice.id)).toEqual([
      "low",
      "medium",
      "high",
      "ultracode",
    ]);
    expect(resolved?.select("high")).toBeNull();
    expect(resolved?.select("unknown")).toBeNull();
    expect(resolved?.select("medium")).toEqual({
      prompt: "Keep my draft",
      modelOptions: [
        { id: "effort", value: "medium" },
        { id: "fastMode", value: true },
      ],
    });
  });

  it("uses reported effort, custom reasoning roles, and prompt-controlled ultrathink", () => {
    const capabilities = {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          role: "reasoning" as const,
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ],
    };
    const reported = resolveReasoningEffortOption({
      capabilities,
      selection: { instanceId: ProviderInstanceId.make("ag"), model: "neon" },
      reportedSelection: {
        instanceId: ProviderInstanceId.make("ag"),
        model: "neon",
        options: [{ id: "thought_level", value: "low" }],
      },
      prompt: "",
    });
    expect(reported?.label).toBe("Low");
    expect(reported?.currentValue).toBe("low");

    const prefixControlled = resolveReasoningEffortOption({
      capabilities: { optionDescriptors: [effortDescriptor] },
      selection,
      prompt: "Ultrathink:\nfix this",
    });
    expect(prefixControlled?.label).toBe("Ultrathink");
    expect(prefixControlled?.ultrathinkInBodyText).toBe(false);
    expect(prefixControlled?.select("medium")).toEqual({
      prompt: "fix this",
      modelOptions: [{ id: "effort", value: "medium" }],
    });

    const bodyLocked = resolveReasoningEffortOption({
      capabilities: { optionDescriptors: [effortDescriptor] },
      selection,
      prompt: "please ultrathink about this",
    });
    expect(bodyLocked?.label).toBe("Ultrathink");
    expect(bodyLocked?.ultrathinkInBodyText).toBe(true);
    expect(bodyLocked?.select("medium")).toBeNull();
  });
});
