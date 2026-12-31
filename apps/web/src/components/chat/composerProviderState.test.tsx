import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { describe, expect, it } from "vite-plus/test";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { updateTeamMemberOptions } from "@t3tools/client-runtime/state/team-roster";
import {
  resolveComposerTraitsInput,
  getComposerProviderState,
  getComposerReasoningStep,
} from "./composerProviderState";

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

  it("stores room effort on the dispatched member and displays it without touching solo options", () => {
    const member = {
      model: MODEL,
      instanceId: INSTANCE,
      options: selections(["reasoningEffort", "medium"], ["custom", true]),
    };
    const other = { ...member, instanceId: ProviderInstanceId.make("other") };
    let roster: readonly ModelSelection[] = [member, other];
    const traits = () =>
      resolveComposerTraitsInput({
        provider: PROVIDER,
        instanceId: INSTANCE,
        model: MODEL,
        models: modelWith([selectDescriptor("reasoningEffort", LEVELS)]),
        modelOptions: roster[0]!.options,
        promptUltrathink: "none",
        onPromptEdit: () => {},
        onDraftModelOptionsChange: () => {
          throw new Error("solo mutation");
        },
        onRoomOptionsChange: (options) => {
          roster = updateTeamMemberOptions(roster, member, options);
        },
      });
    const current = traits()!;
    current.onModelOptionsChange!(step({ modelOptions: current.modelOptions })!.modelOptions);
    expect(traits()?.modelOptions).toEqual(
      selections(["custom", true], ["reasoningEffort", "high"]),
    );
    expect(roster[1]).toEqual(other);
  });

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
