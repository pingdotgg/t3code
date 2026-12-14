import { describe, expect, it } from "@effect/vitest";

import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

import { ACP_SESSION_MODE_OPTION_ID, acpProviderOptionDescriptors } from "./sessionConfig.ts";

describe("acpProviderOptionDescriptors", () => {
  it("maps non-model select options and excludes model and collaboration categories", () => {
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gpt-5.6-sol",
          options: [{ value: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
        },
        {
          id: "collaboration_mode",
          name: "Collaboration mode",
          category: "collaboration_mode",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
        {
          id: "reasoning_effort",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium", description: "Balanced" },
          ],
        },
        {
          id: "permission_mode",
          name: "Permission mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "bypass", name: "Bypass" },
          ],
        },
      ],
      modeState: undefined,
    });

    expect(descriptors).toEqual([
      {
        id: "reasoning_effort",
        label: "Reasoning effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", description: "Balanced" },
        ],
        currentValue: "medium",
        role: "reasoning",
      },
      {
        id: "permission_mode",
        label: "Permission mode",
        type: "select",
        options: [
          { id: "default", label: "Default" },
          { id: "bypass", label: "Bypass" },
        ],
        currentValue: "default",
        role: "mode",
      },
    ]);
  });

  it("synthesizes a mode descriptor for agents without a mode config option", () => {
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [],
      modeState: {
        currentModeId: "safe",
        availableModes: [
          { id: "safe", name: "Safe" },
          { id: "yolo", name: "YOLO", description: "No approvals" },
        ],
      },
    });

    expect(descriptors).toEqual([
      {
        id: ACP_SESSION_MODE_OPTION_ID,
        label: "Mode",
        description: "Session mode advertised by the ACP agent.",
        type: "select",
        options: [
          { id: "safe", label: "Safe" },
          { id: "yolo", label: "YOLO", description: "No approvals" },
        ],
        currentValue: "safe",
        role: "mode",
      },
    ]);
  });

  it("keeps an active choice past the display cap without duplicating mirrored modes", () => {
    const ids = Array.from({ length: 65 }, (_, index) => `level-${index + 1}`);
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "level-65",
          options: ids.map((id) => ({ value: id, name: id })),
        },
      ],
      modeState: {
        currentModeId: "level-1",
        availableModes: ids.map((id) => ({ id, name: id })),
      },
    });

    expect(descriptors).toHaveLength(1);
    const [effort] = descriptors;
    expect(effort?.type === "select" && effort.currentValue).toBe("level-65");
    expect(effort?.type === "select" && effort.options.map((choice) => choice.id)).toEqual(ids);

    // A saved pick of the last row under the cap is still sent, not replaced by the active value.
    const saved = [{ id: "effort", value: "level-64" }];
    const resolved = getProviderOptionDescriptors({
      caps: createModelCapabilities({ optionDescriptors: descriptors }),
      selections: saved,
    });
    expect(buildExplicitProviderOptionSelectionsFromDescriptors(resolved, saved)).toEqual(saved);
  });
});
