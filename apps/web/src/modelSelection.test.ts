import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { deriveEffectiveComposerModelState } from "./composerDraftStore";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { resolveComposerProviderSelection } from "./components/ChatView.logic";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "./providerInstances";
import { resolveModelPickerSelectedModel } from "./components/chat/ModelPickerContent";
import { deriveProviderInstanceEntries } from "./providerInstances";
import {
  getAppModelOptionsForInstance,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
  resolveEffectiveDefaultModelSelection,
} from "./modelSelection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  clearComposerDraftsEnvironment,
  DraftId,
  shownDefaultModelDraftCount,
  useComposerDraftStore,
} from "./composerDraftStore";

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

describe("composer default model stability", () => {
  const ENV_A = EnvironmentId.make("env-a");
  const ENV_B = EnvironmentId.make("env-b");
  const OPENCODE = ProviderInstanceId.make("opencode");

  function defaultModelFor(
    models: ReadonlyArray<string>,
    options: {
      readonly draftKey?: string;
      readonly environmentId?: EnvironmentId;
      readonly statusPending?: boolean;
      readonly upstream?: boolean;
      readonly instanceId?: ProviderInstanceId;
    } = {},
  ) {
    const driver = ProviderDriverKind.make("opencode");
    const instanceId = options.instanceId ?? OPENCODE;
    return deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: null,
      providers: [
        {
          ...provider({ provider: driver, instanceId, models }),
          statusPending: options.statusPending ?? false,
        },
      ],
      selectedProvider: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: null,
      // As a new draft resolves it: a selection without a model.
      projectModelSelection: NO_PROVIDER_MODEL_SELECTION,
      settings: settingsWithProviderInstances(),
      shownDefaultScope: options.upstream
        ? null
        : {
            draftKey: options.draftKey ?? "draft",
            environmentId: options.environmentId ?? ENV_A,
          },
    }).selectedModel;
  }

  it("keeps the default it showed first when the fresh catalog reorders", () => {
    // Relaunch: the cached catalog lists Big Pickle first, then the fresh
    // check lists Beam Free first. The draft has no model of its own.
    const draftKey = "draft-reorder";
    // The placeholder for the running check carries the cached list.
    expect(defaultModelFor(["big-pickle", "beam-free"], { draftKey, statusPending: true })).toBe(
      "big-pickle",
    );
    expect(defaultModelFor([], { draftKey, statusPending: true })).toBe("big-pickle");
    expect(defaultModelFor(["beam-free", "big-pickle"], { draftKey })).toBe("big-pickle");
  });

  it("moves on when the default it showed is no longer listed", () => {
    const draftKey = "draft-removed";
    expect(defaultModelFor(["big-pickle", "beam-free"], { draftKey })).toBe("big-pickle");
    expect(defaultModelFor(["beam-free"], { draftKey })).toBe("beam-free");
    expect(defaultModelFor(["big-pickle", "beam-free"], { draftKey })).toBe("beam-free");
  });

  it("keeps each environment's default for the same instance id", () => {
    // Astra review G: environment B's `opencode` offers only Beam Free; a
    // visit there changed environment A's untouched draft to Beam Free.
    expect(defaultModelFor(["big-pickle", "beam-free"], { environmentId: ENV_A })).toBe(
      "big-pickle",
    );
    expect(defaultModelFor(["beam-free"], { environmentId: ENV_B })).toBe("beam-free");
    expect(defaultModelFor(["beam-free", "big-pickle"], { environmentId: ENV_A })).toBe(
      "big-pickle",
    );
  });

  it("gives every draft its own first default", () => {
    expect(defaultModelFor(["big-pickle", "beam-free"], { draftKey: "first" })).toBe("big-pickle");
    expect(defaultModelFor(["beam-free", "big-pickle"], { draftKey: "second" })).toBe("beam-free");
    expect(defaultModelFor(["beam-free", "big-pickle"], { draftKey: "first" })).toBe("big-pickle");
  });

  it("keeps an explicit choice over the remembered default", () => {
    const driver = ProviderDriverKind.make("opencode");
    expect(defaultModelFor(["big-pickle", "beam-free"], { draftKey: "explicit" })).toBe(
      "big-pickle",
    );
    expect(
      deriveEffectiveComposerModelState({
        threadStarted: false,
        draft: {
          activeProvider: OPENCODE,
          modelSelectionByProvider: {
            [OPENCODE]: createModelSelection(OPENCODE, "beam-free"),
          },
        },
        providers: [
          provider({ provider: driver, instanceId: OPENCODE, models: ["big-pickle", "beam-free"] }),
        ],
        selectedProvider: driver,
        selectedInstanceId: OPENCODE,
        threadModelSelection: null,
        projectModelSelection: NO_PROVIDER_MODEL_SELECTION,
        settings: settingsWithProviderInstances(),
        shownDefaultScope: { draftKey: "explicit", environmentId: ENV_A },
      }).selectedModel,
    ).toBe("beam-free");
  });

  it("carries the default when the draft moves to another environment", () => {
    const draftId = DraftId.make("draft-moved");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(ENV_A, ProjectId.make("scratch")), draftId, {
      threadId: ThreadId.make("thread-moved"),
    });
    expect(
      defaultModelFor(["big-pickle", "beam-free"], { draftKey: draftId, environmentId: ENV_A }),
    ).toBe("big-pickle");
    store.setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(ENV_B, ProjectId.make("project")),
    });
    // Environment B also lists Big Pickle, after Beam Free.
    expect(
      defaultModelFor(["beam-free", "big-pickle"], { draftKey: draftId, environmentId: ENV_B }),
    ).toBe("big-pickle");
    store.clearDraftThread(draftId);
  });

  it("releases a draft's memory with the draft", () => {
    // Astra review G2: clearing, replacing or promoting a draft kept its
    // remembered defaults for the session.
    const ENV_C = EnvironmentId.make("env-c");
    const before = shownDefaultModelDraftCount();
    const store = useComposerDraftStore.getState();
    const remember = (draftId: DraftId, environmentId: EnvironmentId = ENV_A) =>
      defaultModelFor(["big-pickle", "beam-free"], { draftKey: draftId, environmentId });
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const projectRef = scopeProjectRef(ENV_A, ProjectId.make(`cycle-project-${cycle}`));
      const draft = (name: string) => {
        const draftId = DraftId.make(`cycle-${cycle}-${name}`);
        store.setProjectDraftThreadId(projectRef, draftId, {
          threadId: ThreadId.make(`cycle-thread-${cycle}-${name}`),
        });
        remember(draftId);
        return draftId;
      };
      store.clearDraftThread(draft("cleared"));
      // A new draft for the project replaces the untouched one.
      draft("replaced");
      const promoted = draft("promoted");
      store.markDraftThreadPromoting(promoted);
      store.finalizePromotedDraftThread(promoted);
      store.clearProjectDraftThreadById(projectRef, draft("removed"));
      // An environment that is removed takes its drafts and what moved there.
      const moved = draft("moved");
      store.setDraftThreadContext(moved, {
        projectRef: scopeProjectRef(ENV_C, ProjectId.make(`cycle-remote-${cycle}`)),
      });
      remember(moved, ENV_C);
      clearComposerDraftsEnvironment(ENV_C);
      store.clearDraftThread(moved);
    }
    expect(shownDefaultModelDraftCount()).toBe(before);
  });

  it("leaves upstream following the catalog's default", () => {
    const instanceId = ProviderInstanceId.make("opencode_upstream");
    expect(defaultModelFor(["big-pickle", "beam-free"], { upstream: true, instanceId })).toBe(
      "big-pickle",
    );
    expect(defaultModelFor(["beam-free", "big-pickle"], { upstream: true, instanceId })).toBe(
      "beam-free",
    );
  });
});

describe("OpenCode automatic model", () => {
  const OPENCODE = ProviderInstanceId.make("opencode");
  const driver = ProviderDriverKind.make("opencode");
  const GLM = "opencode/glm-5.3-flash-free";
  const BIG_PICKLE = "opencode/big-pickle";

  function openCode(
    models: ReadonlyArray<string>,
    snapshot: Partial<Pick<ServerProvider, "enabled" | "statusPending">> = {},
  ): ServerProvider {
    const base = provider({ provider: driver, instanceId: "opencode", models });
    return {
      ...base,
      ...snapshot,
      // The server marks GLM-5.3-Flash Free as Zen's automatic model.
      models: base.models.map((model) =>
        model.slug === GLM ? { ...model, isDefault: true } : model,
      ),
    };
  }

  function shownModel(input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly draftKey: string;
    readonly threadModelSelection?: ReturnType<typeof createModelSelection>;
    readonly chosen?: string;
  }) {
    return deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: input.chosen
        ? {
            activeProvider: OPENCODE,
            modelSelectionByProvider: { [OPENCODE]: createModelSelection(OPENCODE, input.chosen) },
          }
        : null,
      providers: input.providers,
      selectedProvider: driver,
      selectedInstanceId: OPENCODE,
      threadModelSelection: input.threadModelSelection ?? NO_PROVIDER_MODEL_SELECTION,
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
      shownDefaultScope: { draftKey: input.draftKey, environmentId: EnvironmentId.make("env") },
    }).selectedModel;
  }

  it("is the model OpenCode marks for a Zen-only user, not the first by name", () => {
    expect(shownModel({ providers: [openCode([BIG_PICKLE, GLM])], draftKey: "zen" })).toBe(GLM);
  });

  it("names no other provider's model while OpenCode's snapshot is not enabled yet", () => {
    // First run: settings turn OpenCode on before the server's snapshot does.
    // This showed Codex's default, "gpt-6-astra", under OpenCode.
    const draftKey = "first-run";
    expect(shownModel({ providers: [openCode([], { enabled: false })], draftKey })).toBe("");
    expect(shownModel({ providers: [openCode([BIG_PICKLE, GLM])], draftKey })).toBe(GLM);
  });

  it("names no static model while OpenCode's first check is pending", () => {
    expect(
      shownModel({ providers: [openCode([], { statusPending: true })], draftKey: "pending" }),
    ).toBe("");
  });

  it("keeps a saved model that OpenCode no longer lists, marked unavailable", () => {
    const saved = createModelSelection(OPENCODE, "opencode/kimi-k3");
    expect(
      shownModel({
        providers: [openCode([BIG_PICKLE, GLM])],
        draftKey: "saved",
        threadModelSelection: saved,
      }),
    ).toBe(saved.model);
  });

  it("shows Automatic's model for a dropped free Zen model, which the server swaps the same way", () => {
    const saved = createModelSelection(OPENCODE, "opencode/deepseek-v4.1-flash-free");
    expect(
      shownModel({
        providers: [openCode([BIG_PICKLE, GLM])],
        draftKey: "dropped",
        threadModelSelection: saved,
      }),
    ).toBe(GLM);
  });

  it("keeps an explicit choice, even one never picked automatically", () => {
    expect(
      shownModel({
        providers: [openCode([BIG_PICKLE, GLM])],
        draftKey: "chosen",
        chosen: BIG_PICKLE,
      }),
    ).toBe(BIG_PICKLE);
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
