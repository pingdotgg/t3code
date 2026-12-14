import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { queuedRunEditDraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  applyPinnedModelToDraft,
  getComposerProviderState,
  getComposerReasoningStep,
  resolveComposerBottomRowMode,
} from "./composerProviderState";
import { resolveVisiblePinnedModels } from "./ComposerPinnedModelsRow";

const PROVIDER: ProviderDriverKind = ProviderDriverKind.make("codex");
const MODEL = "test-model";

function selectDescriptor(
  id: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
  promptInjectedValues?: ReadonlyArray<string>,
): Extract<ProviderOptionDescriptor, { type: "select" }> {
  const defaultId = options.find((option) => option.isDefault)?.id;
  return {
    id,
    label: id,
    type: "select",
    options: [...options],
    ...(defaultId ? { currentValue: defaultId } : {}),
    ...(promptInjectedValues && promptInjectedValues.length > 0
      ? { promptInjectedValues: [...promptInjectedValues] }
      : {}),
  };
}

function booleanDescriptor(
  id: string,
  currentValue?: boolean,
): Extract<ProviderOptionDescriptor, { type: "boolean" }> {
  return {
    id,
    label: id,
    type: "boolean",
    ...(typeof currentValue === "boolean" ? { currentValue } : {}),
  };
}

function modelWith(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ServerProviderModel> {
  return [
    { slug: MODEL, name: MODEL, isCustom: false, capabilities: { optionDescriptors: descriptors } },
  ];
}

function selections(
  ...entries: Array<[string, string | boolean]>
): ReadonlyArray<ProviderOptionSelection> {
  return entries.map(([id, value]) => ({ id, value }));
}

describe("getComposerProviderState", () => {
  it("uses descriptor defaults for display without dispatching them as overrides", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ]),
      ]),
      modelOptions: undefined,
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: "high",
      modelOptionsForDispatch: undefined,
    });
  });

  it("preserves selections that match defaults so deepMerge can overwrite prior state", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
        booleanDescriptor("fastMode"),
      ]),
      modelOptions: selections(["effort", "high"], ["fastMode", false]),
    });

    expect(state.modelOptionsForDispatch).toEqual(
      selections(["effort", "high"], ["fastMode", false]),
    );
  });

  it("drops selections for descriptors the model does not declare", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([booleanDescriptor("thinking")]),
      modelOptions: selections(["effort", "max"], ["thinking", false]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: null,
      modelOptionsForDispatch: selections(["thinking", false]),
    });
  });

  it.each([
    {
      driver: "opencode",
      model: "opencode/kimi-k3",
      catalogModel: "opencode/big-pickle",
      options: selections(["variant", "max"], ["agent", "build"]),
    },
  ])(
    "preserves explicit $driver options when the selected model is absent from the catalog",
    ({ driver, model, catalogModel, options }) => {
      const state = getComposerProviderState({
        provider: ProviderDriverKind.make(driver),
        model,
        models: [{ slug: catalogModel, name: catalogModel, isCustom: false, capabilities: {} }],
        modelOptions: options,
      });

      expect(state.modelOptionsForDispatch).toEqual(options);
    },
  );

  it("defaults fastMode to false when the provider reports true but the user has not selected it", () => {
    const state = getComposerProviderState({
      provider: ProviderDriverKind.make("cursor"),
      model: MODEL,
      models: modelWith([booleanDescriptor("fastMode", true)]),
      modelOptions: undefined,
    });

    expect(state.modelOptionsForDispatch).toEqual(selections(["fastMode", false]));
  });
});

describe("resolveModelSpeedMode", () => {
  it("resolves Fast and Standard for models with a fastMode toggle", async () => {
    const { resolveModelSpeedMode } = await import("./ComposerModelEffort");
    expect(
      resolveModelSpeedMode({
        descriptors: [booleanDescriptor("fastMode", false)],
      }),
    ).toEqual({
      option: { id: "fastMode", value: false },
      label: "Standard",
    });

    expect(
      resolveModelSpeedMode({
        descriptors: [booleanDescriptor("fastMode", true)],
      }),
    ).toEqual({
      option: { id: "fastMode", value: true },
      label: "Fast",
    });
  });

  it("resolves Standard, Fast, and Ultrafast for Codex models with serviceTier", async () => {
    const { resolveModelSpeedMode } = await import("./ComposerModelEffort");
    const serviceTier = selectDescriptor("serviceTier", [
      { id: "default", label: "Standard", isDefault: true },
      { id: "fast", label: "Fast" },
      { id: "ultrafast", label: "Ultrafast" },
    ]);

    expect(
      resolveModelSpeedMode({
        descriptors: [serviceTier],
      }),
    ).toEqual({
      option: { id: "serviceTier", value: "default" },
      label: "Standard",
    });

    expect(
      resolveModelSpeedMode({
        descriptors: [{ ...serviceTier, currentValue: "fast" }],
      }),
    ).toEqual({
      option: { id: "serviceTier", value: "fast" },
      label: "Fast",
    });

    expect(
      resolveModelSpeedMode({
        descriptors: [{ ...serviceTier, currentValue: "ultrafast" }],
      }),
    ).toEqual({
      option: { id: "serviceTier", value: "ultrafast" },
      label: "Ultrafast",
    });
  });

  it("returns null for models without speed modes", async () => {
    const { resolveModelSpeedMode } = await import("./ComposerModelEffort");
    expect(
      resolveModelSpeedMode({
        descriptors: [
          selectDescriptor("effort", [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ]),
        ],
      }),
    ).toBeNull();
  });
});

describe("getComposerReasoningStep", () => {
  const LEVELS = [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "persistent", label: "Persistent" },
  ];
  const INSTANCE = ProviderInstanceId.make("codex");

  function step(input: Partial<Parameters<typeof getComposerReasoningStep>[0]>) {
    return getComposerReasoningStep({
      provider: PROVIDER,
      instanceId: INSTANCE,
      model: MODEL,
      models: modelWith([selectDescriptor("reasoningEffort", LEVELS)]),
      modelOptions: undefined,
      prompt: "Fix the bug",
      cursor: 0,
      direction: 1,
      ...input,
    });
  }

  it("walks the catalog order, wrapping at both ends and keeping the other traits", () => {
    const models = modelWith([
      selectDescriptor("contextWindow", [
        { id: "200k", label: "200k", isDefault: true },
        { id: "1m", label: "1M" },
      ]),
      selectDescriptor("reasoningEffort", LEVELS),
    ]);
    for (const [from, direction, to] of [
      ["low", -1, "persistent"],
      ["low", 1, "medium"],
      ["high", 1, "persistent"],
      ["persistent", 1, "low"],
      ["high", -1, "medium"],
    ] as const) {
      expect(
        step({
          models,
          modelOptions: selections(["contextWindow", "1m"], ["reasoningEffort", from]),
          direction,
        }),
        `${from} by ${direction}`,
      ).toStrictEqual({
        prompt: "Fix the bug",
        cursor: 0,
        modelOptions: selections(["contextWindow", "1m"], ["reasoningEffort", to]),
      });
    }
  });
});

describe("resolveComposerBottomRowMode", () => {
  const base = {
    hasPinnedModels: true,
    answeringQuestion: false,
    threadStarted: false,
    isTurnRunning: false,
    isEditingQueuedMessage: false,
    override: null,
  } as const;

  it("defaults to both rows on a thread with no prompts yet", () => {
    expect(resolveComposerBottomRowMode(base)).toStrictEqual({
      canUsePinMode: true,
      mode: "both",
      pinsOpenedManually: false,
    });
  });

  it("defaults to custom controls once the thread has prompts, a running turn, or a queued edit", () => {
    for (const patch of [
      { threadStarted: true },
      { isTurnRunning: true },
      { isEditingQueuedMessage: true },
    ]) {
      expect(resolveComposerBottomRowMode({ ...base, ...patch })).toStrictEqual({
        canUsePinMode: true,
        mode: "custom",
        pinsOpenedManually: false,
      });
    }
  });

  it("reopens pinned models manually as both rows with the toggle active", () => {
    expect(
      resolveComposerBottomRowMode({ ...base, threadStarted: true, override: "pins" }),
    ).toStrictEqual({
      canUsePinMode: true,
      mode: "both",
      pinsOpenedManually: true,
    });
    expect(resolveComposerBottomRowMode({ ...base, override: "custom" })).toStrictEqual({
      canUsePinMode: true,
      mode: "custom",
      pinsOpenedManually: false,
    });
  });

  it("disables pin mode without pins or while the composer answers a question", () => {
    expect(
      resolveComposerBottomRowMode({ ...base, hasPinnedModels: false, override: "pins" }),
    ).toStrictEqual({
      canUsePinMode: false,
      mode: "custom",
      pinsOpenedManually: false,
    });
    expect(
      resolveComposerBottomRowMode({ ...base, answeringQuestion: true, override: "pins" }),
    ).toStrictEqual({
      canUsePinMode: false,
      mode: "custom",
      pinsOpenedManually: false,
    });
  });
});

describe("applyPinnedModelToDraft", () => {
  const threadRef = scopeThreadRef(
    EnvironmentId.make("environment-local"),
    ThreadId.make("thread"),
  );
  const remembered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5");
  const pinned = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5-mini");

  it("keeps the thread's remembered model when a pin is chosen for a queued message", () => {
    useComposerDraftStore.getState().setStickyModelSelection(remembered);
    const queuedDraft = queuedRunEditDraftId(threadRef, "run-queued");

    applyPinnedModelToDraft({
      draftTarget: queuedDraft,
      modelSelection: pinned,
      driverKind: PROVIDER,
      rememberAsSticky: false,
    });

    const store = useComposerDraftStore.getState();
    expect(store.stickyModelSelectionByProvider[remembered.instanceId]?.model).toBe("gpt-5");
    const draft = store.getComposerDraft(queuedDraft);
    expect(draft?.modelSelectionByProvider[pinned.instanceId]?.model).toBe("gpt-5-mini");
  });

  it("remembers a pin chosen in the thread's own composer", () => {
    useComposerDraftStore.getState().setStickyModelSelection(remembered);

    applyPinnedModelToDraft({
      draftTarget: threadRef,
      modelSelection: pinned,
      driverKind: PROVIDER,
      rememberAsSticky: true,
    });

    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[pinned.instanceId]?.model,
    ).toBe("gpt-5-mini");
  });
});

describe("resolveVisiblePinnedModels", () => {
  const codexId = ProviderInstanceId.make("codex");
  const missingId = ProviderInstanceId.make("missing");
  const codexModels = [
    { slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null },
    { slug: "gpt-5-mini", name: "GPT-5 Mini", isCustom: false, capabilities: null },
  ];
  const providerInstanceEntries = [
    {
      instanceId: codexId,
      driverKind: PROVIDER,
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "ready" as const,
      isDefault: true,
      isAvailable: true,
      models: codexModels,
      snapshot: {
        driver: PROVIDER,
        instanceId: codexId,
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: codexModels,
        slashCommands: [],
        skills: [],
      },
    },
  ];
  const modelOptionsByInstance = new Map([
    [
      codexId,
      [
        { slug: "gpt-5", name: "GPT-5", isCustom: false },
        { slug: "gpt-5-mini", name: "GPT-5 Mini", isCustom: false },
      ],
    ],
  ]);

  it("preserves full-array source indices while skipping unavailable provider instances", () => {
    const resolved = resolveVisiblePinnedModels({
      pins: [
        { id: "p-missing", provider: missingId, model: "other" },
        { id: "p-first", provider: codexId, model: "gpt-5-mini" },
        { id: "p-second", provider: codexId, model: "gpt-5" },
      ],
      providerInstanceEntries,
      modelOptionsByInstance,
    });

    expect(resolved.map((item) => ({ id: item.pin.id, sourceIndex: item.sourceIndex }))).toEqual([
      { id: "p-first", sourceIndex: 1 },
      { id: "p-second", sourceIndex: 2 },
    ]);
  });
});
