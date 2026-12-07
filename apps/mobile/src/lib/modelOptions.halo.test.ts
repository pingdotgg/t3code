import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId, type ModelSelection, type ServerConfig } from "@t3tools/contracts";

import {
  buildModelOptions,
  isModelSelectionUnavailable,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  type ModelOption,
} from "./modelOptions";

describe("mobile model options", () => {
  describe("Antigravity selections", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("google_work"),
      model: "gemini-3.1-pro-high",
      options: [{ id: "native-option", value: "saved/opaque-choice" }],
    };
    const model = {
      slug: selection.model,
      name: "Gemini 3.1 Pro High",
      subProvider: "Google",
      isCustom: false,
      isDefault: true,
      isLegacy: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "native-option",
            label: "Native option",
            type: "select",
            options: [{ id: "current/default", label: "Default", isDefault: true }],
            currentValue: "current/default",
          },
        ],
      },
    };
    const config = {
      providers: [
        {
          instanceId: selection.instanceId,
          driver: "antigravity",
          displayName: "Google Work",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [model],
        },
      ],
    } as unknown as ServerConfig;

    it("keeps an exact selection when its model leaves and returns to the catalog", () => {
      const changedConfig = {
        ...config,
        providers: config.providers.map((provider) => ({
          ...provider,
          models: provider.models.map((model) => ({ ...model, slug: "gemini-3.1-pro-low" })),
        })),
      };

      expect(resolveDefaultableModelSelection(changedConfig, selection, null)).toBe(selection);
      expect(isModelSelectionUnavailable(changedConfig, selection, null)).toBe(true);
      const options = buildModelOptions(changedConfig, selection, undefined, null);
      const missing = options.find((option) => option.selection.model === selection.model);
      expect(missing).toMatchObject({
        label: selection.model,
        providerLabel: "Google Work",
        providerDriver: "antigravity",
        isUnavailable: true,
        capabilities: null,
      });
      expect(missing?.selection).toBe(selection);
      expect(
        resolveNewTaskModelSelection({
          draftSelection: null,
          projectDefaultSelection: resolveDefaultableModelSelection(changedConfig, selection, null),
          mobileDefaultSelection: null,
          stickySelection: null,
          environmentDefaultSelection: null,
          modelOptions: options,
        }),
      ).toBe(selection);

      const [restored] = buildModelOptions(config, selection, undefined, null);
      expect(isModelSelectionUnavailable(config, selection, null)).toBe(false);
      expect(restored?.isUnavailable).not.toBe(true);
      expect(restored?.selection).toBe(selection);
      expect(resolveDefaultableModelSelection(config, selection, null)).toBe(selection);
      expect(
        buildModelOptions(config, null, undefined, null)[0]?.selection.options,
      ).toBeUndefined();
    });
  });

  it("resolves new tasks from draft, project override, mobile default, sticky, environment default, then provider defaults", () => {
    const draft = { instanceId: ProviderInstanceId.make("codex"), model: "draft" };
    const project = { instanceId: ProviderInstanceId.make("codex"), model: "project" };
    const mobileDefault = { instanceId: ProviderInstanceId.make("codex"), model: "mobile-default" };
    const sticky = { instanceId: ProviderInstanceId.make("codex"), model: "sticky" };
    const environmentDefault = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "environment-default",
    };
    const providerDefault = {
      selection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
      isDefault: true,
    } as ModelOption;
    const firstAvailable = {
      selection: { instanceId: ProviderInstanceId.make("codex"), model: "first" },
      isDefault: false,
    } as ModelOption;
    const resolve = (
      draftSelection: ModelSelection | null,
      projectDefaultSelection: ModelSelection | null,
      mobileDefaultSelection: ModelSelection | null,
      stickySelection: ModelSelection | null,
      environmentDefaultSelection: ModelSelection | null,
    ) =>
      resolveNewTaskModelSelection({
        draftSelection,
        projectDefaultSelection,
        mobileDefaultSelection,
        stickySelection,
        environmentDefaultSelection,
        modelOptions: [firstAvailable, providerDefault],
      });

    expect(resolve(draft, project, mobileDefault, sticky, environmentDefault)).toBe(draft);
    expect(resolve(null, project, mobileDefault, sticky, environmentDefault)).toBe(project);
    expect(resolve(null, null, mobileDefault, sticky, environmentDefault)).toBe(mobileDefault);
    expect(resolve(null, null, null, sticky, environmentDefault)).toBe(sticky);
    expect(resolve(null, null, null, null, environmentDefault)).toBe(environmentDefault);
    expect(resolve(null, null, null, null, null)).toBe(providerDefault.selection);

    expect(
      resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: null,
        mobileDefaultSelection: null,
        stickySelection: null,
        environmentDefaultSelection: null,
        modelOptions: [firstAvailable],
      }),
    ).toBe(firstAvailable.selection);

    const unavailable = { ...providerDefault, isUnavailable: true };
    expect(
      resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: null,
        mobileDefaultSelection: null,
        stickySelection: null,
        environmentDefaultSelection: null,
        modelOptions: [unavailable],
      }),
    ).toBeNull();
  });
});
