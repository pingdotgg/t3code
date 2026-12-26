import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { scheduledTaskDefaultModel, visibleDefaultModel } from "./scheduledTaskModel.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const projectId = ProjectId.make("project");

const provider = (instanceId: ProviderInstanceId, models: ReadonlyArray<object>, extra = {}) => ({
  instanceId,
  driver: instanceId === codex ? "codex" : "claudeAgent",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: models.map((model) => ({ isCustom: false, capabilities: null, ...model })),
  ...extra,
});

describe("scheduledTaskDefaultModel", () => {
  const projectSelection = { instanceId: codex, model: "project-model" };
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: codex, model: "environment-model" },
    },
    providers: [
      provider(codex, [
        { slug: "environment-model", name: "Environment" },
        { slug: "project-model", name: "Project" },
      ]),
    ],
  } as unknown as ServerConfig;

  it("prefers the project's configured model", () => {
    expect(
      scheduledTaskDefaultModel(config, { id: projectId, defaultModelSelection: projectSelection }),
    ).toEqual(projectSelection);
    const overridden = {
      ...config,
      settings: {
        ...config.settings,
        projectSettingsOverrides: { [projectId]: { defaultModelSelection: projectSelection } },
      },
    };
    expect(scheduledTaskDefaultModel(overridden, { id: projectId })).toEqual(projectSelection);
  });

  it("keeps a default model saved as the alias of the provider's default", () => {
    const antigravity = ProviderInstanceId.make("antigravity");
    const saved = { instanceId: antigravity, model: ANTIGRAVITY_DEFAULT_MODEL };
    const withAlias = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved,
        providerInstances: { [antigravity]: { driver: "antigravity", enabled: true } },
      },
      providers: [
        {
          ...provider(antigravity, [
            { slug: "gemini-4-carbon", isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] },
          ]),
          driver: "antigravity",
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(withAlias, null)).toEqual(saved);
  });

  // Clients drifted on these: Nitro kept a signed-out default, web offered hidden models.
  it("skips defaults and models a new task could not run or the picker hides", () => {
    const drifted = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: claude, model: "opus" },
        providerModelPreferences: { [codex]: { hiddenModels: ["hidden"], modelOrder: [] } },
      },
      providers: [
        provider(claude, [{ slug: "opus" }], { auth: { status: "unauthenticated" } }),
        provider(codex, [
          { slug: "legacy", isLegacy: true },
          { slug: "hidden", isDefault: true },
          { slug: "listed" },
        ]),
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(drifted, null)).toEqual({
      instanceId: codex,
      model: "listed",
    });
  });

  it("skips a saved default the user hid, unless it is a custom model", () => {
    const withSavedDefault = (isCustom: boolean, isLegacy = false) =>
      ({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: { instanceId: codex, model: "hidden" },
          providerModelPreferences: { [codex]: { hiddenModels: ["hidden"], modelOrder: [] } },
        },
        providers: [
          provider(claude, [{ slug: "other-provider", isDefault: true }]),
          provider(codex, [
            { slug: "hidden", isCustom, isLegacy },
            { slug: "listed", isDefault: true },
          ]),
        ],
      }) as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(withSavedDefault(true), null)?.model).toBe("hidden");
    expect(scheduledTaskDefaultModel(withSavedDefault(false), null)?.model).toBe("listed");
    expect(scheduledTaskDefaultModel(withSavedDefault(false, true), null)?.model).toBe("listed");
  });
});

describe("visibleDefaultModel", () => {
  const source = (hiddenModels: ReadonlyArray<string>, saved: string | null = "saved") =>
    ({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved === null ? null : { instanceId: codex, model: saved },
        providerModelPreferences: { [codex]: { hiddenModels, modelOrder: [] } },
      },
      providers: [provider(codex, [{ slug: "saved" }, { slug: "listed", isDefault: true }])],
    }) as unknown as ServerConfig;

  it("replaces only a hidden default, and never invents one", () => {
    expect(visibleDefaultModel(source([]), projectId)?.model).toBe("saved");
    expect(visibleDefaultModel(source(["saved"]), projectId)?.model).toBe("listed");
    expect(visibleDefaultModel(source(["saved", "listed"]), projectId)?.model).toBe("saved");
    expect(visibleDefaultModel(source([], null), projectId)).toBeNull();
  });
});
