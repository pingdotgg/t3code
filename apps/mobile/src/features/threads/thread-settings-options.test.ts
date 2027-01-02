import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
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
    const unset = { projectDefaultSet: false, lastUsed: null };
    expect(resolveNewThreadRuntimeMode("full-access", "auto", capped, unset)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("approval-required", "auto", capped, unset)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, "auto", capped, unset)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", undefined, unset)).toBe(
      "full-access",
    );
  });

  it("starts in the mode last used in the project when no project default is set", () => {
    const unset = { projectDefaultSet: false, lastUsed: "auto" as const };
    expect(resolveNewThreadRuntimeMode(undefined, "full-access", undefined, unset)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("full-access", "full-access", undefined, unset)).toBe(
      "full-access",
    );
  });

  it("lets a set project default beat the mode last used", () => {
    const set = { projectDefaultSet: true, lastUsed: "auto" as const };
    expect(resolveNewThreadRuntimeMode(undefined, "full-access", undefined, set)).toBe(
      "full-access",
    );
  });

  it("falls back to the default when the managed ceiling refuses the last used mode", () => {
    const capped = policy("Corp", "auto");
    const last = { projectDefaultSet: false, lastUsed: "full-access" as const };
    expect(resolveNewThreadRuntimeMode(undefined, "auto", capped, last)).toBe("auto");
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
