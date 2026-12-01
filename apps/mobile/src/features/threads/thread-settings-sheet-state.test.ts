import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { ProviderInstanceId, type ProviderOptionSelection } from "@t3tools/contracts";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  canSelectModelOption,
  favoriteCatalogModels,
  resolveSelectedModelOption,
  visibleCatalogModels,
} from "./thread-settings-sheet-state";

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: "Service Tier",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "priority", label: "Fast" },
          ],
          currentValue: "default",
        },
      ],
    },
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  appAtomRegistry.set(modelOptionMemoryAtom, {});
});

describe("thread settings sheet state", () => {
  it("restores remembered options immediately when switching models", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");

    const selected = resolveSelectedModelOption({
      pressed,
      restoreSelection: withRememberedModelOptions,
    });

    expect(selected.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: selected.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(selected.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("keeps catalog defaults for scheduled-task picks even when options are remembered", () => {
    rememberModelOptions("codex", "gpt-other", [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ]);
    const pressed = modelOption("gpt-other");

    const selected = resolveSelectedModelOption({
      pressed,
    });

    expect(selected.selection).toEqual(pressed.selection);
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: selected.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual([
      { id: "effort", value: "medium" },
      { id: "serviceTier", value: "default" },
    ]);
  });

  // regression: #16816 sync model favorites and visibility across clients
  it("cannot select a hidden model exposed only for visibility management", () => {
    const option = modelOption("gpt-next");
    expect(
      canSelectModelOption(option, [
        { providerKey: "codex", providerLabel: "Codex", models: [{ ...option, isHidden: true }] },
      ]),
    ).toBe(false);
  });

  it("cannot select a model after sign-out removes it from the catalog", () => {
    const option = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [option] };

    expect(canSelectModelOption(option, [group])).toBe(true);
    expect(canSelectModelOption(option, [])).toBe(false);
    expect(
      canSelectModelOption(option, [
        {
          ...group,
          models: [{ ...option, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });

  it("finds legacy models by search without enabling Show legacy models", () => {
    const current = modelOption("gpt-next");
    const legacy = { ...modelOption("claude-opus-4-8"), label: "Claude Opus 4.8", isLegacy: true };
    const visible = (query: string) =>
      visibleCatalogModels({
        models: [current, legacy],
        providerLabel: "Codex",
        query,
        favoriteKeys: new Set(),
        favoritesOnly: false,
        showLegacy: false,
        isDisplayed: () => false,
      }).map((model) => model.label);

    expect(visible("")).toEqual(["gpt-next"]);
    expect(visible("   ")).toEqual(["gpt-next"]);
    expect(visible("Claude Opus 4.8")).toEqual(["Claude Opus 4.8"]);
  });

  it("collects favorites across providers in catalog order", () => {
    const codexFav = modelOption("gpt-6.2-sol");
    const codexOther = modelOption("gpt-6-luna");
    const unavailableFav: ModelOption = {
      ...modelOption("grok-build"),
      key: "fx:grok-build",
      subtitle: "Grok subscription",
      providerKey: "fx",
      providerLabel: "fx",
      providerDriver: "fx",
      selection: { instanceId: ProviderInstanceId.make("fx"), model: "grok-build" },
    };
    const claudeFav: ModelOption = {
      ...modelOption("claude-opus-5-5"),
      key: "claude:claude-opus-5-5",
      label: "Claude Opus 5.5",
      providerKey: "claude",
      providerLabel: "Claude",
      providerDriver: "claudeAgent",
      isLegacy: true,
      selection: {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-opus-5-5",
        options: [],
      },
    };
    const providerGroups = [
      { providerKey: "codex", providerLabel: "Codex", models: [codexOther, codexFav] },
      { providerKey: "claude", providerLabel: "Claude", models: [claudeFav] },
      {
        providerKey: "fx",
        providerLabel: "fx",
        models: [unavailableFav],
        subProviders: [{ name: "Grok subscription", unavailableReason: "Signed out." }],
      },
    ];
    const favoriteKeys = new Set([codexFav.key, claudeFav.key, unavailableFav.key]);

    expect(favoriteCatalogModels(providerGroups, favoriteKeys).map((model) => model.key)).toEqual([
      codexFav.key,
      claudeFav.key,
    ]);
    expect(favoriteCatalogModels(providerGroups, new Set())).toEqual([]);
  });
});
