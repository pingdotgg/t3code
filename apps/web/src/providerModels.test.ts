import {
  ProviderDriverKind,
  type ModelCapabilities,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getProviderModelCapabilities } from "./providerModels";

const PROVIDER = ProviderDriverKind.make("claudeAgent");

function capabilities(id: string): ModelCapabilities {
  return {
    optionDescriptors: [{ id, label: id, type: "boolean" }],
  };
}

function model(input: {
  slug: string;
  capabilities: ModelCapabilities;
  aliases?: ReadonlyArray<string>;
  isCustom?: boolean;
}): ServerProviderModel {
  return {
    slug: input.slug,
    name: input.slug,
    ...(input.aliases ? { aliases: [...input.aliases] } : {}),
    isCustom: input.isCustom ?? false,
    capabilities: input.capabilities,
  };
}

function agentCapabilities(input: {
  options: ReadonlyArray<{ id: string; isDefault?: boolean }>;
  currentValue?: string;
}): ModelCapabilities {
  return {
    optionDescriptors: [
      {
        id: "agent",
        label: "Agent",
        type: "select",
        options: input.options.map((option) => ({
          id: option.id,
          label: option.id,
          ...(option.isDefault === true ? { isDefault: true } : {}),
        })),
        ...(input.currentValue === undefined ? {} : { currentValue: input.currentValue }),
      },
    ],
  };
}

function agentCapabilitiesFor(input: {
  options: ReadonlyArray<{ id: string; isDefault?: boolean }>;
  currentValue?: string;
}): ModelCapabilities {
  const caps = agentCapabilities(input);
  return getProviderModelCapabilities(
    [model({ slug: "synthetic-model", capabilities: caps })],
    "synthetic-model",
    PROVIDER,
  );
}

function agentDescriptor(caps: ModelCapabilities) {
  const descriptor = (caps.optionDescriptors ?? []).find((candidate) => candidate.id === "agent");
  return descriptor?.type === "select" ? descriptor : undefined;
}

describe("getProviderModelCapabilities", () => {
  it("resolves model-declared aliases", () => {
    const aliasCapabilities = capabilities("aliased-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["Legacy-Synthetic-Model"],
        capabilities: aliasCapabilities,
      }),
    ];

    expect(getProviderModelCapabilities(models, "legacy-synthetic-model", PROVIDER)).toEqual(
      aliasCapabilities,
    );
  });

  it("prefers an exact custom slug over a built-in model alias", () => {
    const customCapabilities = capabilities("custom-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["custom-model"],
        capabilities: capabilities("built-in-option"),
      }),
      model({ slug: "custom-model", capabilities: customCapabilities, isCustom: true }),
    ];

    expect(getProviderModelCapabilities(models, " custom-model ", PROVIDER)).toEqual(
      customCapabilities,
    );
  });
});

describe("agent option with the plan agent hidden", () => {
  it("does not silently select another agent when plan was stored", () => {
    const descriptor = agentDescriptor(
      agentCapabilitiesFor({
        options: [{ id: "reviewer" }, { id: "writer" }],
        currentValue: "plan",
      }),
    );

    expect(descriptor).toEqual({
      id: "agent",
      label: "Agent",
      type: "select",
      options: [
        { id: "reviewer", label: "reviewer" },
        { id: "writer", label: "writer" },
      ],
    });
    expect(descriptor).not.toHaveProperty("currentValue");
  });

  it("keeps the declared default agent instead of the first option", () => {
    const descriptor = agentDescriptor(
      agentCapabilitiesFor({
        options: [{ id: "reviewer" }, { id: "writer", isDefault: true }],
        currentValue: "plan",
      }),
    );

    expect(descriptor?.currentValue).toBe("writer");
  });

  it("keeps a stored selection that is still visible", () => {
    const descriptor = agentDescriptor(
      agentCapabilitiesFor({
        options: [{ id: "reviewer" }, { id: "writer", isDefault: true }],
        currentValue: "reviewer",
      }),
    );

    expect(descriptor?.currentValue).toBe("reviewer");
  });

  it("drops the agent control when plan is the only agent", () => {
    const caps = agentCapabilitiesFor({
      options: [{ id: "plan", isDefault: true }],
      currentValue: "plan",
    });

    expect(agentDescriptor(caps)).toBeUndefined();
    expect(caps.optionDescriptors ?? []).toEqual([]);
  });

  it("still offers plan when the caller asks for the plan agent", () => {
    const caps = getProviderModelCapabilities(
      [
        model({
          slug: "synthetic-model",
          capabilities: agentCapabilities({
            options: [{ id: "plan" }, { id: "build", isDefault: true }],
            currentValue: "plan",
          }),
        }),
      ],
      "synthetic-model",
      PROVIDER,
      true,
    );

    const descriptor = agentDescriptor(caps);
    expect(descriptor?.currentValue).toBe("plan");
    expect(descriptor?.options.map((option) => option.id)).toEqual(["plan", "build"]);
  });
});
