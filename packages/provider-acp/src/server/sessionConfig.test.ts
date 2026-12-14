import { describe, expect, it } from "@effect/vitest";

import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  acpProviderOptionDescriptors,
} from "./sessionConfig.ts";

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

  it("flattens grouped select choices and drops empty or duplicate values", () => {
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "sandbox",
          name: "Sandbox",
          type: "select",
          currentValue: "workspace",
          options: [
            {
              groupId: "standard",
              name: "Standard",
              options: [
                { value: "workspace", name: "Workspace" },
                { value: " ", name: "Blank" },
              ],
            },
            {
              groupId: "extra",
              name: "Extra",
              options: [
                { value: "workspace", name: "Duplicate" },
                { value: "full", name: "Full" },
              ],
            },
          ],
        },
      ],
      modeState: undefined,
    });

    expect(descriptors).toEqual([
      {
        id: "sandbox",
        label: "Sandbox",
        type: "select",
        options: [
          { id: "workspace", label: "Workspace" },
          { id: "full", label: "Full" },
        ],
        currentValue: "workspace",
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

  it("suppresses the synthetic mode descriptor when modes duplicate a config option", () => {
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "off", name: "Thinking: off" },
            { value: "medium", name: "Thinking: medium" },
          ],
        },
      ],
      modeState: {
        currentModeId: "medium",
        availableModes: [
          { id: "off", name: "Thinking: off" },
          { id: "medium", name: "Thinking: medium" },
        ],
      },
    });

    expect(descriptors.map((descriptor) => descriptor.id)).toEqual(["thinking"]);
  });

  it("does not let an unrelated select option hide the session modes API", () => {
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "unrelated",
          name: "Unrelated",
          type: "select",
          currentValue: "safe",
          options: [
            { value: "safe", name: "Safe" },
            { value: "yolo", name: "YOLO" },
          ],
        },
      ],
      modeState: {
        currentModeId: "safe",
        availableModes: [
          { id: "safe", name: "Safe" },
          { id: "yolo", name: "YOLO" },
        ],
      },
    });

    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      "unrelated",
      ACP_SESSION_MODE_OPTION_ID,
    ]);
  });

  it("preserves canonical opaque option values and omits values the wire would mutate", () => {
    const exactValue = "value:with:opaque-markers";
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "opaque",
          name: "Opaque",
          type: "select",
          currentValue: exactValue,
          options: [
            { value: exactValue, name: "Exact" },
            { value: " value with spaces ", name: "Would be trimmed" },
            { value: "x".repeat(257), name: "Too long" },
          ],
        },
      ],
      modeState: undefined,
    });

    expect(descriptors[0]).toMatchObject({
      id: "opaque",
      currentValue: exactValue,
      options: [{ id: exactValue, label: "Exact" }],
    });
  });

  it("keeps an active choice past the cap as an extra row", () => {
    const ids = Array.from({ length: 80 }, (_, index) => `level-${index}`);
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      options: ids.map((id) => ({ value: id, name: id })),
    };
    const modeState = {
      currentModeId: "level-70",
      availableModes: ids.map((id) => ({ id, name: id })),
    };
    const shown = (currentValue: string) => {
      const descriptors = acpProviderOptionDescriptors({
        configOptions: [{ ...effort, currentValue }],
        modeState,
      });
      // The mode list mirrors the option whichever choice each has active, so it is not shown twice.
      expect(descriptors).toHaveLength(1);
      const [descriptor] = descriptors;
      if (descriptor?.type !== "select") throw new Error("Expected a select descriptor");
      return { currentValue: descriptor.currentValue, ids: descriptor.options.map(({ id }) => id) };
    };

    expect(shown("level-79")).toEqual({
      currentValue: "level-79",
      ids: [...ids.slice(0, 64), "level-79"],
    });
    expect(shown("level-63")).toEqual({ currentValue: "level-63", ids: ids.slice(0, 64) });
    expect(shown("unadvertised")).toEqual({ currentValue: undefined, ids: ids.slice(0, 64) });

    const [mode] = acpProviderOptionDescriptors({ configOptions: [], modeState });
    expect(mode?.type === "select" && mode.currentValue).toBe("level-70");
    expect(mode?.type === "select" && mode.options).toHaveLength(65);
  });

  it("selects the empty choice only when it is the current value", () => {
    const option = {
      id: "effort",
      name: "Effort",
      type: "select" as const,
      options: [
        { value: "", name: "Off" },
        { value: "high", name: "High" },
      ],
    };
    const currentValueFor = (configOption: typeof option & { currentValue?: string }) => {
      const [descriptor] = acpProviderOptionDescriptors({
        configOptions: [configOption],
        modeState: undefined,
      });
      return descriptor?.currentValue;
    };

    expect(currentValueFor(option)).toBeUndefined();
    expect(currentValueFor({ ...option, currentValue: "" })).toBe(ACP_EMPTY_OPTION_VALUE);
  });
});
