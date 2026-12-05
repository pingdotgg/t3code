import { describe, expect, it } from "@effect/vitest";

import {
  ACP_LITERAL_EMPTY_OPTION_VALUE,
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

  it("keeps a later model-category selector reachable after the primary one", () => {
    // Cline 3.0.70-3.0.73 advertise a provider selector, then the model selector, both as "model".
    const descriptors = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "provider",
          name: "Provider",
          category: "model",
          type: "select",
          currentValue: "cline-pass",
          options: [
            { value: "cline", name: "Cline Usage-Billing" },
            { value: "cline-pass", name: "ClinePass" },
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "cline-pass/kimi-k3.1-pro",
          options: [
            { value: "cline-pass/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
            { value: "cline-pass/glm-5.3", name: "GLM-5.3" },
          ],
        },
      ],
      modeState: undefined,
    });

    expect(descriptors).toContainEqual(
      expect.objectContaining({
        id: "model",
        type: "select",
        currentValue: "cline-pass/kimi-k3.1-pro",
        options: [
          { id: "cline-pass/kimi-k3.1-pro", label: "Kimi K3.1 Pro" },
          { id: "cline-pass/glm-5.3", label: "GLM-5.3" },
        ],
      }),
    );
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

  it("keeps an empty choice distinct from a literal _t3/empty value", () => {
    const values = ["", "_t3/empty", "_t3/empty/literal"];
    const [descriptor] = acpProviderOptionDescriptors({
      configOptions: [
        {
          id: "setting",
          name: "Setting",
          type: "select",
          currentValue: "_t3/empty",
          options: values.map((value) => ({ value, name: value ? " " : "Auto" })),
        },
      ],
      modeState: undefined,
    });

    expect(descriptor).toMatchObject({
      options: [
        { id: "_t3/empty", label: "Auto" },
        { id: ACP_LITERAL_EMPTY_OPTION_VALUE, label: "_t3/empty" },
        { id: "_t3/empty/literal", label: "_t3/empty/literal" },
      ],
      currentValue: ACP_LITERAL_EMPTY_OPTION_VALUE,
    });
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
});
