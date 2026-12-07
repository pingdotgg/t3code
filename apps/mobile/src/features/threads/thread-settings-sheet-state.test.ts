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
  modelMatchesCatalogQuery,
  modelSelectionForPress,
} from "./thread-settings-sheet-state";

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    slug: model,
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
  it("finds a model whose name and query encode the same accent differently", () => {
    const model = { ...modelOption("cafe-pro"), label: "Caf\u00e9 Pro" };
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Pi", query: "Cafe\u0301 Pro" })).toBe(
      true,
    );
  });

  it("restores remembered options immediately when pressing another model", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pressed] };

    const next = modelSelectionForPress({
      pressed,
      pressedIsApplied: false,
      providerGroups: [group],
      restoreSelection: withRememberedModelOptions,
    });

    expect(next?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: next?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(next?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("ignores presses on the already applied model", () => {
    const pressed = modelOption("gpt-current");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pressed] };

    expect(
      modelSelectionForPress({
        pressed,
        pressedIsApplied: true,
        providerGroups: [group],
        restoreSelection: withRememberedModelOptions,
      }),
    ).toBeNull();
  });

  it("cannot select a model that is unavailable, hidden, or removed from the catalog", () => {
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
    expect(
      canSelectModelOption(option, [
        {
          ...group,
          models: [{ ...option, isHidden: true }],
        },
      ]),
    ).toBe(false);
    expect(
      modelSelectionForPress({
        pressed: option,
        pressedIsApplied: false,
        providerGroups: [],
      }),
    ).toBeNull();
  });
});
