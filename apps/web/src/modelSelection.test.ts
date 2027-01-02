import {
  modelOverrideSwitch,
  turnsOnModelOverride,
} from "@t3tools/client-runtime/scoped-model-selection";
import {
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { deriveEffectiveComposerModelState } from "./composerDraftStore";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { resolveComposerProviderSelection } from "./components/ChatView.logic";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "./providerInstances";
import { resolveModelPickerSelectedModel } from "./components/chat/ModelPickerContent";
import { deriveProviderInstanceEntries } from "./providerInstances";
import {
  defaultModelSelectionsAreMixed,
  getAppModelOptionsForInstance,
  offersScopedModel,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
  resolveEffectiveDefaultModelSelection,
} from "./modelSelection";

function provider(input: {
  provider?: ProviderDriverKind;
  instanceId: string;
  models?: ReadonlyArray<string>;
  supportsTextGeneration?: boolean;
}): ServerProvider {
  const driver =
    input.provider ??
    (input.instanceId.startsWith("claude_")
      ? ProviderDriverKind.make("claudeAgent")
      : ProviderDriverKind.make("codex"));
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver,
    ...(input.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: input.supportsTextGeneration }),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

function settingsWithProviderInstances(): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: [] },
      },
      [ProviderInstanceId.make("claude_openrouter")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: ["openai/gpt-5.5"] },
      },
    },
  };
}

describe("instance-scoped model selection", () => {
  it("falls back when the selected model is hidden", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settings,
        providers,
        "claude-opus-4-6",
      ),
    ).toBe("claude-sonnet-4-6");
    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settings,
        providers,
        "claude-opus-4-6",
        { preserveUnavailableSelection: true },
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("falls back instead of resolving a custom slug against the wrong instance", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  describe.each([
    {
      driverName: "pi",
      availableModel: "default",
      missingModel: "anthropic/claude-sonnet-4",
    },
    {
      driverName: "acpRegistry",
      availableModel: "default",
      missingModel: "gateway/chosen-model",
    },
    {
      driverName: "opencode",
      availableModel: "opencode/big-pickle",
      missingModel: "opencode/kimi-k3",
    },
    {
      driverName: "antigravity",
      availableModel: "gemini-3.1-pro",
      missingModel: "gemini-3.1-pro-high",
    },
    {
      driverName: "cursor",
      availableModel: "auto-smart",
      missingModel: "claude-opus-5-5",
    },
  ])("$driverName catalog gaps", ({ driverName, availableModel, missingModel }) => {
    it("preserves a selected model when a catalog refresh no longer contains it", () => {
      const providers = [
        provider({
          provider: ProviderDriverKind.make(driverName),
          instanceId: driverName,
          models: [availableModel],
        }),
      ];

      expect(
        resolveAppModelSelectionForInstance(
          ProviderInstanceId.make(driverName),
          settingsWithProviderInstances(),
          providers,
          missingModel,
          { preserveUnavailableSelection: true },
        ),
      ).toBe(missingModel);
      expect(
        resolveAppModelSelectionForInstance(
          ProviderInstanceId.make(driverName),
          settingsWithProviderInstances(),
          providers,
          missingModel,
        ),
      ).toBe(availableModel);
    });
  });

  it("falls back from an explicit draft with a missing model on a static catalog", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const driver = ProviderDriverKind.make("claudeAgent");
    const providers = [provider({ provider: driver, instanceId, models: ["claude-opus-5-5"] })];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeProvider: instanceId,
        modelSelectionByProvider: {
          [instanceId]: createModelSelection(instanceId, "claude-missing", [
            { id: "effort", value: "max" },
          ]),
        },
      },
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: settingsWithProviderInstances(),
    });
    const dispatch = getComposerProviderState({
      provider: driver,
      model: state.selectedModel,
      models: providers[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(dispatch.modelOptionsForDispatch).toBeUndefined();
  });

  it("keeps a Codex thread's stored model when a catalog refresh omits it", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const stored = createModelSelection(instanceId, "gpt-6.2-sol", [
      { id: "effort", value: "high" },
    ]);
    const codex = provider({ provider: driver, instanceId, models: ["gpt-6-astra"] });
    const providers = [
      { ...codex, models: codex.models.map((model) => ({ ...model, isDefault: true })) },
    ];
    const state = deriveEffectiveComposerModelState({
      threadStarted: true,
      draft: null,
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: stored,
      projectModelSelection: null,
      settings: settingsWithProviderInstances(),
    });

    expect(state.selectedModel).toBe("gpt-6.2-sol");
  });

  it("keeps a started thread's saved model after the user hides it", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const stored = createModelSelection(instanceId, "gpt-6.1-sol", [
      { id: "effort", value: "xhigh" },
    ]);
    const codex = provider({
      provider: driver,
      instanceId,
      models: ["gpt-6.1-sol", "gpt-6-astra"],
    });
    const providers = [
      {
        ...codex,
        models: codex.models.map((model) => ({
          ...model,
          isDefault: model.slug === "gpt-6-astra",
        })),
      },
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [instanceId]: { hiddenModels: ["gpt-6.1-sol"], modelOrder: [] },
      },
    };
    const state = deriveEffectiveComposerModelState({
      threadStarted: true,
      draft: null,
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: stored,
      projectModelSelection: null,
      settings,
    });

    expect(state.selectedModel).toBe("gpt-6.1-sol");
    expect(state.modelOptions?.[instanceId]).toEqual(stored.options);
    // ChatComposer builds the picker's options this way; the trigger label reads them.
    const entry = deriveProviderInstanceEntries(providers)[0]!;
    const pickerLabel = resolveModelPickerSelectedModel({
      driverKind: driver,
      model: state.selectedModel,
      options: getAppModelOptionsForInstance(settings, entry, state.selectedModel, {
        keepHiddenSelection: true,
      }),
    });
    expect(pickerLabel?.slug).toBe("gpt-6.1-sol");
    // A thread that has not picked the hidden model does not see it.
    expect(
      getAppModelOptionsForInstance(settings, entry, "gpt-6-astra", {
        keepHiddenSelection: true,
      }).map((option) => option.slug),
    ).toEqual(["gpt-6-astra"]);
  });

  it("preserves an explicit draft OpenCode selection while the catalog is empty", () => {
    const instanceId = ProviderInstanceId.make("opencode_work");
    const driver = ProviderDriverKind.make("opencode");
    const draftSelection = createModelSelection(instanceId, "openrouter/kimi-k3", [
      { id: "variant", value: "max" },
      { id: "agent", value: "build" },
    ]);
    const providers = [provider({ provider: driver, instanceId, models: [] })];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeProvider: instanceId,
        modelSelectionByProvider: { [instanceId]: draftSelection },
      },
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: settingsWithProviderInstances(),
    });

    expect(state.selectedModel).toBe("openrouter/kimi-k3");
    expect(state.modelOptions?.[instanceId]).toEqual(draftSelection.options);
  });

  it("preserves saved options through dispatch when the model is absent from the catalog", () => {
    const instanceId = ProviderInstanceId.make("opencode");
    const driver = ProviderDriverKind.make("opencode");
    const providers = [provider({ provider: driver, instanceId, models: ["opencode/big-pickle"] })];
    const saved = createModelSelection(instanceId, "opencode/kimi-k3", [
      { id: "variant", value: "max" },
      { id: "agent", value: "build" },
    ]);
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: null,
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: saved,
      projectModelSelection: null,
      settings: settingsWithProviderInstances(),
    });
    const dispatch = getComposerProviderState({
      provider: driver,
      model: state.selectedModel,
      models: providers[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(
      createModelSelection(instanceId, state.selectedModel, dispatch.modelOptionsForDispatch),
    ).toEqual(saved);
  });

  describe("composer model option precedence", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const driver = ProviderDriverKind.make("claudeAgent");
    const base = provider({ provider: driver, instanceId, models: ["claude-opus-5-5"] });
    const providers = [
      {
        ...base,
        models: base.models.map((model) => ({
          ...model,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select" as const,
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "medium",
              },
            ],
          },
        })),
      },
    ];
    const settingsDefault = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "high" },
    ]);
    const dispatchedSelection = (
      threadModelSelection: ReturnType<typeof createModelSelection> | null,
    ) => {
      const state = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft: null,
        providers,
        selectedProvider: driver,
        selectedInstanceId: instanceId,
        threadModelSelection,
        projectModelSelection: settingsDefault,
        settings: settingsWithProviderInstances(),
      });
      const dispatch = getComposerProviderState({
        provider: driver,
        model: state.selectedModel,
        models: providers[0]!.models,
        modelOptions: state.modelOptions?.[instanceId],
      });
      return createModelSelection(
        instanceId,
        state.selectedModel,
        dispatch.modelOptionsForDispatch,
      );
    };

    it("does not inherit settings options for an optionless existing thread", () => {
      const threadSelection = createModelSelection(instanceId, "claude-opus-5-5");
      expect(dispatchedSelection(threadSelection)).toEqual(threadSelection);
    });

    it("keeps the options it was saved with", () => {
      const threadSelection = createModelSelection(instanceId, "claude-opus-5-5", [
        { id: "effort", value: "medium" },
      ]);
      expect(dispatchedSelection(threadSelection)).toEqual(threadSelection);
    });

    it("leaves the settings default's options in place before a thread exists", () => {
      expect(dispatchedSelection(null)).toEqual(settingsDefault);
    });
  });

  it("keeps a custom-instance draft model while dropping unsupported options", () => {
    const instanceId = ProviderInstanceId.make("claude_openrouter");
    const driver = ProviderDriverKind.make("claudeAgent");
    const providers = [
      provider({ provider: driver, instanceId: "claudeAgent", models: ["claude-opus-5"] }),
      provider({ provider: driver, instanceId, models: ["claude-opus-5"] }),
    ];
    const threadSelection = createModelSelection(instanceId, "claude-opus-5", [
      { id: "effort", value: "high" },
    ]);
    const draftSelection = createModelSelection(instanceId, "openai/gpt-5.5", [
      { id: "effort", value: "max" },
    ]);
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeProvider: instanceId,
        modelSelectionByProvider: { [instanceId]: draftSelection },
      },
      providers,
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: threadSelection,
      projectModelSelection: null,
      settings: settingsWithProviderInstances(),
    });
    const dispatch = getComposerProviderState({
      provider: driver,
      model: state.selectedModel,
      models: providers[1]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(
      createModelSelection(instanceId, state.selectedModel, dispatch.modelOptionsForDispatch),
    ).toEqual(createModelSelection(instanceId, "openai/gpt-5.5"));
  });

  it("keeps the default instance's draft model off a custom instance of the same driver", () => {
    const driver = ProviderDriverKind.make("opencode");
    const defaultInstanceId = ProviderInstanceId.make("opencode");
    const kimiInstanceId = ProviderInstanceId.make("kimi_api");
    const kimiModel = "kimi-code-plan-global/k3.1-pro";
    const providers = [
      provider({
        provider: driver,
        instanceId: defaultInstanceId,
        models: ["opencode-go/kimi-k3.1-pro"],
      }),
      provider({ provider: driver, instanceId: kimiInstanceId, models: [kimiModel] }),
    ];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeProvider: kimiInstanceId,
        modelSelectionByProvider: {
          [defaultInstanceId]: createModelSelection(defaultInstanceId, "opencode-go/kimi-k3.1-pro"),
        },
      },
      providers,
      selectedProvider: driver,
      selectedInstanceId: kimiInstanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });

    expect(state.selectedModel).toBe(kimiModel);
  });

  it("does not select a provider that cannot generate system text", () => {
    const instanceId = ProviderInstanceId.make("antigravity");
    const unsupported = {
      ...provider({
        provider: ProviderDriverKind.make("antigravity"),
        instanceId,
        models: ["gemini-3.1-pro"],
      }),
      supportsTextGeneration: false,
    };
    const supported = provider({ instanceId: "codex", models: ["gpt-5.6-sol"] });
    const settings = {
      ...settingsWithProviderInstances(),
      textGenerationModelSelection: createModelSelection(instanceId, "gemini-3.1-pro"),
    };

    expect(resolveAppModelSelectionState(settings, [unsupported, supported])).toEqual(
      createModelSelection(supported.instanceId, "gpt-5.6-sol"),
    );
    expect(resolveAppModelSelectionState(settings, [unsupported])).toEqual(
      NO_PROVIDER_MODEL_SELECTION,
    );
  });
});

describe("resolveAppModelSelectionState in a project scope", () => {
  it("skips a provider the project turned off", () => {
    const projectId = ProjectId.make("project");
    const codex = ProviderInstanceId.make("codex");
    const lab = ProviderInstanceId.make("lab");
    // The registry's shape for a provider it could not start.
    const unavailableClaude: ServerProvider = {
      ...provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
      enabled: false,
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      availability: "unavailable",
    };
    const providers = [
      provider({ instanceId: "codex", models: ["gpt-6-luna"] }),
      unavailableClaude,
      provider({ instanceId: "lab", models: ["gpt-6-sol"] }),
    ];
    const environmentSettings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [lab]: { driver: ProviderDriverKind.make("codex"), enabled: true } },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codex]: { enabled: false } } },
      },
      textGenerationModelSelection: createModelSelection(codex, "gpt-6-luna"),
    };
    // What Settings → Threads receives for the project scope.
    const settings = {
      ...environmentSettings,
      textGenerationModelSelection: resolveProjectSettings(environmentSettings, projectId).settings
        .textGenerationModelSelection,
    };

    expect(
      resolveAppModelSelectionState(
        settings,
        providers,
        providerInstanceEntriesFor(providers, settings, projectId),
      ),
    ).toEqual(createModelSelection(lab, "gpt-6-sol"));
  });
});

describe("default model settings and new-thread composer parity", () => {
  it.each([
    ["hidden", "claudeAgent", "claude-opus-5", "claude-opus-5-5", "medium"],
    ["visible", "claudeAgent", "claude-opus-5", "claude-opus-5", "max"],
    ["unavailable", "opencode", "openrouter/kimi-k3", "openrouter/kimi-k3", null],
  ] as const)(
    "resolves the %s default and its traits",
    (visibility, kind, model, expectedModel, effort) => {
      const driver = ProviderDriverKind.make(kind);
      const instanceId = ProviderInstanceId.make(`${kind}_work`);
      const snapshot = provider({ provider: driver, instanceId });
      const models: ServerProvider["models"] = ["claude-opus-5-5", "claude-opus-5"].map(
        (slug, index) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: (index === 0 ? ["medium", "high"] : ["high", "max"]).map(
                  (id, optionIndex) => ({ id, label: id, isDefault: optionIndex === 0 }),
                ),
              },
            ],
          },
        }),
      );
      const providers = [{ ...snapshot, models }];
      const stored = createModelSelection(instanceId, model, [{ id: "effort", value: "max" }]);
      const settings: UnifiedSettings = {
        ...settingsWithProviderInstances(),
        providerModelPreferences: {
          [instanceId]: { hiddenModels: visibility === "hidden" ? [model] : [], modelOrder: [] },
        },
      };
      // ChatView builds the local draft with the project default as its thread selection.
      const composer = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft: null,
        providers,
        selectedProvider: driver,
        selectedInstanceId: instanceId,
        threadModelSelection: stored,
        projectModelSelection: stored,
        settings,
      });
      const effective = resolveEffectiveDefaultModelSelection(settings, providers, stored);
      const traits = (model: string, modelOptions: typeof stored.options) =>
        getComposerProviderState({
          provider: driver,
          model,
          models,
          modelOptions,
        });
      const composerTraits = traits(composer.selectedModel, composer.modelOptions?.[instanceId]);

      expect(composer.selectedModel).toBe(expectedModel);
      expect(traits(effective.model, effective.options)).toEqual(composerTraits);
      expect(effective).toEqual({ ...stored, model: composer.selectedModel });
      expect(composerTraits.promptEffort).toBe(effort);
    },
  );
});

describe("composer fallback to another instance of the same driver", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const disabled = ProviderInstanceId.make("claudeAgent");
  const fallback = ProviderInstanceId.make("claude_team");
  const effortModels: ServerProvider["models"] = [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: ["medium", "high", "xhigh"].map((id) => ({
              id,
              label: id,
              isDefault: id === "medium",
            })),
          },
        ],
      },
    },
  ];
  const providers: ReadonlyArray<ServerProvider> = [
    {
      ...provider({ provider: claude, instanceId: disabled }),
      enabled: false,
      models: effortModels,
    },
    { ...provider({ provider: claude, instanceId: fallback }), models: effortModels },
  ];
  const picked = createModelSelection(disabled, "claude-opus-5-5", [
    { id: "effort", value: "xhigh" },
  ]);

  // The same steps useComposerProviderModel takes, without the draft store.
  function composerFor(input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly draft?: Parameters<typeof deriveEffectiveComposerModelState>[0]["draft"];
    readonly threadModelSelection: ReturnType<typeof createModelSelection>;
    readonly customModels?: Partial<Record<string, ReadonlyArray<string>>>;
  }) {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: Object.fromEntries(
        input.providers.map((provider) => [
          provider.instanceId,
          {
            driver: provider.driver,
            enabled: provider.enabled,
            config: {
              customModels: (input.customModels?.[provider.instanceId] ?? []).map((slug) => ({
                slug,
                name: slug,
                capabilities: null,
              })),
            },
          },
        ]),
      ),
    };
    const selection = resolveComposerProviderSelection({
      entries: providerInstanceEntriesFor(input.providers, settings, null),
      candidateInstanceIds: [input.threadModelSelection.instanceId],
      lockedProvider: null,
      lockedInstanceId: undefined,
    });
    const selectedInstanceId = selection.selectedProviderEntry!.instanceId;
    const selectedProvider = selection.selectedProviderEntry!.driverKind;
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: input.draft ?? null,
      providers: input.providers,
      selectedProvider,
      selectedInstanceId,
      requestedInstanceId: selection.requestedInstanceId,
      threadModelSelection: input.threadModelSelection,
      projectModelSelection: null,
      settings,
    });
    const traits = getComposerProviderState({
      provider: selectedProvider,
      model: state.selectedModel,
      models: selection.selectedProviderEntry!.models,
      modelOptions: state.modelOptions?.[selectedInstanceId],
    });
    return { selectedInstanceId, state, traits };
  }

  it("keeps the requested instance's effort on the fallback instance", () => {
    const { selectedInstanceId, state, traits } = composerFor({
      providers,
      threadModelSelection: picked,
    });

    expect(selectedInstanceId).toBe(fallback);
    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(traits.promptEffort).toBe("xhigh");
    expect(
      createModelSelection(fallback, state.selectedModel, traits.modelOptionsForDispatch),
    ).toEqual(
      createModelSelection(fallback, "claude-opus-5-5", [{ id: "effort", value: "xhigh" }]),
    );
  });

  it("does not carry options picked with another model", () => {
    // An optionless draft pick takes its options from the thread, which holds another model.
    const { state, traits } = composerFor({
      providers,
      threadModelSelection: createModelSelection(disabled, "claude-sonnet-4-6", [
        { id: "effort", value: "high" },
      ]),
      draft: {
        activeProvider: disabled,
        modelSelectionByProvider: { [disabled]: createModelSelection(disabled, "claude-opus-5-5") },
      },
    });

    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(traits.promptEffort).toBe("medium");
    expect(traits.modelOptionsForDispatch).toBeUndefined();
  });
});

describe("model selections across environments", () => {
  function environment(id: string, settings: ServerSettings) {
    return {
      environmentId: EnvironmentId.make(id),
      label: id,
      connection: { phase: "connected" as const },
      serverConfig: { settings },
    };
  }

  const laptop = environment("Laptop", DEFAULT_SERVER_SETTINGS);
  const server = environment("Server", DEFAULT_SERVER_SETTINGS);
  const all = settingsFilterScope([laptop, server], null);

  const local: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "chatgpt",
      email: "work@example.com",
      workspaceId: "team",
      subscriptionAccount: true,
    },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
  const remote = {
    ...local,
    instanceId: ProviderInstanceId.make("codex_server"),
    auth: { ...local.auth, type: "maxplan", email: "Work@example.com" },
  };
  const otherWorkspace = { ...local, auth: { ...local.auth, workspaceId: "other" } };
  const selection = {
    instanceId: local.instanceId,
    model: "gpt-6-luna",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const onServer = { ...selection, instanceId: remote.instanceId };
  const accountSettings = (account: ServerProvider) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
  });
  const localSettings = accountSettings(local);
  const remoteSettings = accountSettings(remote);
  const configured = [environment("Laptop", localSettings), environment("Server", remoteSettings)];
  const options = (providers: readonly ServerProvider[] | undefined) => ({
    modelSource: {
      projectId: null,
      settings: localSettings,
      offersModel: offersScopedModel(DEFAULT_CLIENT_SETTINGS),
      providers: [local],
      providersFor: (id: EnvironmentId) => (id === laptop.environmentId ? [local] : providers),
    },
  });

  const modelTarget = (providers: ServerProvider[], choice: typeof selection | null) => ({
    projectId: null,
    providers,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map((p) => [p.instanceId, { driver: p.driver }]),
      ),
      defaultModelSelection: choice,
    },
  });
  const laptopChoice = modelTarget([local], selection);
  const mixed = (...targets: ReturnType<typeof modelTarget>[]) =>
    defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, targets);

  it("saves the matching account even when the same ID belongs to another workspace", () => {
    const patch = { defaultModelSelection: selection, textGenerationModelSelection: selection };
    const plan = planScopedSettingsPatch(all, configured, patch, options([otherWorkspace, remote]));
    expect(plan.serverWrites.map((write) => write.patch)).toEqual([
      patch,
      { defaultModelSelection: onServer, textGenerationModelSelection: onServer },
    ]);
  });

  it("treats the same slot as shared when each machine signs in to it differently", () => {
    const apiKey = { ...local, auth: { status: "authenticated" as const, type: "apiKey" } };
    const targets = [configured[0]!, environment("Server", localSettings)];
    const patch = { defaultModelSelection: selection };
    for (const slot of [otherWorkspace, apiKey]) {
      const plan = planScopedSettingsPatch(all, targets, patch, options([slot]));
      expect(plan.serverWrites.map((write) => write.patch)).toEqual([patch, patch]);
      for (const choice of [selection, null]) {
        expect(mixed(modelTarget([local], choice), modelTarget([slot], choice))).toBe(false);
      }
    }
  });

  it("keeps an older server's matching ID without using its email to infer a different ID", () => {
    const { subscriptionAccount: _flag, ...auth } = local.auth;
    const patch = { defaultModelSelection: selection };
    expect(
      planScopedSettingsPatch(
        all,
        [configured[0]!, environment("Server", localSettings)],
        patch,
        options([{ ...local, auth }]),
      ).serverWrites[1]?.patch,
    ).toEqual(patch);
    expect(
      planScopedSettingsPatch(all, configured, patch, options([{ ...remote, auth }])).serverWrites,
    ).toEqual([]);
  });

  it("never redirects a subscription to an API that shadows its ID", () => {
    const patch = { textGenerationModelSelection: selection };
    const settings = {
      ...remoteSettings,
      textGenerators: {
        [remote.instanceId]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://example.com/v1",
          enabled: true,
          apiKey: "",
        },
      },
    };
    const targets = [configured[0]!, environment("Server", settings)];
    const plan = planScopedSettingsPatch(all, targets, patch, options([remote]));
    expect(plan.unavailableReason).toContain("Server");
    expect(plan.serverWrites).toEqual([]);
  });

  it("compares workspaces and model options consistently from either environment", () => {
    const server = (choice: typeof selection) => modelTarget([otherWorkspace, remote], choice);
    expect(mixed(laptopChoice, server(onServer))).toBe(false);
    expect(mixed(server(onServer), laptopChoice)).toBe(false);
    expect(mixed(laptopChoice, server(selection))).toBe(true);
    expect(mixed(modelTarget([], selection), laptopChoice, server(selection))).toBe(true);
    const noWorkspace = { ...local, auth: { ...local.auth, workspaceId: undefined } };
    expect(mixed(laptopChoice, modelTarget([noWorkspace], selection))).toBe(false);
    const high = { ...onServer, options: [{ id: "reasoningEffort", value: "high" }] };
    expect(mixed(laptopChoice, server(high))).toBe(true);
  });

  it("turns a mixed override on, and clears it only when no other machine has the model", () => {
    const key = "sourceControlWriterModelSelection";
    const targets = resolveScopedSettingsTargets(all, [
      environment("Laptop", { ...localSettings, [key]: selection }),
      environment("Server", localSettings),
    ]);
    expect(modelOverrideSwitch(targets, key)).toEqual({
      overridden: true,
      switchState: { checked: false, mixed: true },
    });
    const turnsOn = (providers: ServerProvider[]) =>
      turnsOnModelOverride(targets, options(providers).modelSource, key, selection);
    expect(turnsOn([local])).toBe(true);
    expect(turnsOn([])).toBe(false);
  });

  it("saves a project's model under the ID its account has on each machine", () => {
    const project = ProjectId.make("project");
    const scope = settingsFilterScope(
      configured,
      configured.map(({ environmentId }) => ({ environmentId, id: project })),
    );
    const patch = { defaultModelSelection: selection };
    const plan = planScopedSettingsPatch(scope, configured, patch, options([remote]));
    expect(plan.serverWrites.map((write) => write.patch.projectSettingsOverrides)).toEqual([
      { [project]: { defaultModelSelection: selection } },
      { [project]: { defaultModelSelection: onServer } },
    ]);
  });

  it("does not send a queued model choice after the destination account disappears", async () => {
    const readSettings = (id: EnvironmentId) =>
      id === laptop.environmentId ? localSettings : remoteSettings;
    const registry = AtomRegistry.make();
    const sent: [EnvironmentId, ServerSettingsPatch][] = [];
    let finishEarlierSave = () => {};
    const earlierSave = new Promise<void>((resolve) => (finishEarlierSave = resolve));
    const write = createScopedSettingsWriter({
      registry,
      updateSettings: {
        label: "update settings",
        run: (_registry, { environmentId, input }) =>
          Effect.promise(async () => {
            sent.push([environmentId, input.patch]);
            await earlierSave;
            return applyServerSettingsPatch(readSettings(environmentId), input.patch);
          }),
      },
      readSettings,
      deniesScope: () => false,
    });
    const providers: ServerProvider[] = [remote];
    const earlier = { reviewGuidesEnabled: true };
    const patch = { defaultModelSelection: selection };
    const first = write(configured, (current) => planScopedSettingsPatch(all, current, earlier));
    const queued = write(configured, (current) =>
      planScopedSettingsPatch(all, current, patch, options(providers)),
    );
    const shown = () =>
      applyPendingScopedWrites(configured, registry.get(pendingScopedWritesAtom)).map(
        ({ serverConfig }) => serverConfig.settings.defaultModelSelection,
      );
    expect(shown()).toEqual([selection, onServer]);

    // Server loses its account while the choice waits behind the earlier save.
    providers.pop();
    expect(shown()).toEqual([selection, null]);
    finishEarlierSave();
    await first;
    const result = await queued;

    expect(sent).toEqual([
      [laptop.environmentId, earlier],
      [server.environmentId, earlier],
      [laptop.environmentId, patch],
    ]);
    expect(result.savedEnvironments).toMatchObject([{ environmentId: laptop.environmentId }]);
    expect(result.failedEnvironments).toMatchObject([
      {
        environmentId: server.environmentId,
        message: expect.stringContaining("unavailable on Server"),
      },
    ]);
  });

  it("does not save when no slot matches and the account is unknown or ambiguous", () => {
    const cases: (ServerProvider[] | undefined)[] = [
      undefined,
      [remote, { ...remote, instanceId: ProviderInstanceId.make("other") }],
      [{ ...remote, auth: { ...remote.auth, endpoint: "https://example.test" } }],
      [{ ...remote, auth: { ...remote.auth, workspaceId: undefined } }],
    ];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...localSettings.providerInstances,
        ...remoteSettings.providerInstances,
        [ProviderInstanceId.make("other")]: { driver: local.driver },
      },
    };
    const targets = [configured[0]!, environment("Server", settings)];
    for (const providers of cases) {
      const plan = planScopedSettingsPatch(
        all,
        targets,
        { defaultModelSelection: selection },
        options(providers),
      );
      expect(plan.serverWrites).toEqual([]);
      expect(plan.unavailableReason).toContain("Server");
    }
  });
});
