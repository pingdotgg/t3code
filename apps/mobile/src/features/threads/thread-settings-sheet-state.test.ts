import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerConfig,
} from "@t3tools/contracts";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  canCommitPendingModel,
  modelMatchesCatalogQuery,
  pendingModelAfterPress,
  providerUsageByKey,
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

  it("previews remembered options before Save when switching models", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");

    const pending = pendingModelAfterPress({
      current: modelOption("gpt-next"),
      pressed,
      pressedIsApplied: false,
      restoreSelection: withRememberedModelOptions,
    });

    expect(pending?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: pending?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(pending?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("cannot save a staged model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });
});

describe("provider header usage", () => {
  const checkedAt = "2026-10-28T00:00:00.000Z";
  const configWith = (input: {
    readonly providers: ReadonlyArray<unknown>;
    readonly usageLimitSources?: ReadonlyArray<unknown>;
  }) =>
    ({
      providers: input.providers,
      usageLimitSources: input.usageLimitSources ?? [],
    }) as unknown as ServerConfig;

  it("collects native and bound HTTP usage, skipping unusable providers and errored sources", () => {
    const config = configWith({
      providers: [
        {
          instanceId: "codex",
          usageLimits: {
            checkedAt,
            windows: [{ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 32 }],
          },
        },
        {
          instanceId: "claude",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
        },
        { instanceId: "gemini" },
        { instanceId: "pi" },
      ],
      usageLimitSources: [
        {
          id: "http-quota",
          kind: "http",
          label: "Quotas",
          checkedAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "bound",
              label: "Claude",
              providerInstanceId: "claude",
              windows: [
                {
                  id: "daily",
                  kind: "other",
                  label: "Daily",
                  labels: { "zh-CN": "日额度" },
                  usedPercent: 20,
                },
              ],
            },
            {
              id: "unbound",
              label: "Other",
              windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 99 }],
            },
          ],
        },
        {
          id: "http-broken",
          kind: "http",
          label: "Broken",
          checkedAt,
          error: "Offline",
          accounts: [],
          quotaAccounts: [
            {
              id: "failed-bound",
              label: "Pi",
              providerInstanceId: "pi",
              windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 5 }],
            },
          ],
        },
      ],
    });

    const usage = providerUsageByKey(config);
    expect([...usage.keys()]).toEqual(["codex", "claude"]);
    expect(usage.get("codex")).toEqual({ remaining: 68 });
    expect(usage.get("claude")).toMatchObject({
      remaining: 80,
      quotaWindow: { id: "daily", kind: "other", label: "Daily" },
    });
  });

  it("returns the shared quota reading for every provider bound to one account", () => {
    const config = configWith({
      providers: [
        { instanceId: "claude" },
        { instanceId: "codex" },
        { instanceId: "gemini" },
        { instanceId: "unbound" },
      ],
      usageLimitSources: [
        {
          id: "http-shared",
          kind: "http",
          label: "Shared",
          checkedAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "shared",
              label: "Shared quota",
              providerInstanceId: "claude",
              providerInstanceIds: ["claude", "codex", "gemini"],
              windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 20 }],
            },
          ],
        },
      ],
    });

    const usage = providerUsageByKey(config);
    expect([...usage.keys()]).toEqual(["claude", "codex", "gemini"]);
    for (const providerId of ["claude", "codex", "gemini"]) {
      expect(usage.get(providerId)).toMatchObject({ remaining: 80 });
    }
  });

  it("returns no readings without a server config", () => {
    expect(providerUsageByKey(undefined).size).toBe(0);
  });
});
