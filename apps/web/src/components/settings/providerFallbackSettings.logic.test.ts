import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelEsque } from "../chat/providerIconUtils";
import {
  appendFallbackOrderItem,
  clampFallbackPercent,
  MAX_PROVIDER_FALLBACK_ORDER,
  moveFallbackOrderItem,
  pickSeedFallbackSelection,
  removeFallbackOrderItem,
  replaceFallbackOrderItem,
  resolveEffectiveFallbackPolicy,
  resolveScopedFallbackPolicy,
  summarizeFallbackPolicy,
} from "./providerFallbackSettings.logic";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

describe("providerFallbackSettings.logic", () => {
  it("clamps fallback percentages to 0..100 integers", () => {
    expect(clampFallbackPercent(-10)).toBe(0);
    expect(clampFallbackPercent(105)).toBe(100);
    expect(clampFallbackPercent(12.6)).toBe(13);
    expect(clampFallbackPercent(Number.NaN)).toBe(0);
  });

  it("resolves shared default vs this-device override without exposing device keys", () => {
    const shared: ProviderFallbackPolicy = {
      ...DEFAULT_PROVIDER_FALLBACK_POLICY,
      enabled: true,
      order: [{ instanceId: codex, model: "gpt-5.5" }],
    };
    const deviceOverride: ProviderFallbackPolicy = {
      ...shared,
      enabled: false,
    };
    const secretKey = "device-secret-key-abc123";
    const settings = {
      providerFallback: shared,
      providerFallbackByDevice: { [secretKey]: deviceOverride },
    };

    const effective = resolveEffectiveFallbackPolicy(settings, secretKey);
    expect(effective).toEqual({ policy: deviceOverride, overridden: true });
    const summary = summarizeFallbackPolicy(effective.policy, effective.overridden);
    expect(summary).toBe("Off on this device");
    expect(summary).not.toContain(secretKey);

    expect(resolveScopedFallbackPolicy(settings, null, "device")).toEqual({
      policy: shared,
      hasOverride: false,
      editingDevice: false,
    });
    expect(resolveScopedFallbackPolicy(settings, "other-device", "device")).toEqual({
      policy: shared,
      hasOverride: false,
      editingDevice: true,
    });
  });

  it("enforces uniqueness, max length, reordering, and removal on fallback order", () => {
    const first = { instanceId: codex, model: "gpt-5.5" };
    const second = {
      instanceId: claude,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    };
    let order = appendFallbackOrderItem([], first);
    order = appendFallbackOrderItem(order, first);
    expect(order).toHaveLength(1);

    order = appendFallbackOrderItem(order, second);
    expect(order).toEqual([first, second]);

    // Replacing index 0 with duplicate of index 1 is ignored.
    expect(
      replaceFallbackOrderItem(order, 0, { instanceId: claude, model: "claude-opus-4-6" }),
    ).toEqual([first, second]);

    // Updating options on the same (instanceId, model) at index 1 succeeds.
    const updatedSecond = { ...second, options: [{ id: "effort", value: "medium" }] };
    expect(replaceFallbackOrderItem(order, 1, updatedSecond)).toEqual([first, updatedSecond]);

    expect(moveFallbackOrderItem(order, 1, -1)).toEqual([second, first]);
    expect(moveFallbackOrderItem(order, 0, -1)).toEqual([first, second]);
    expect(removeFallbackOrderItem(order, 0)).toEqual([second]);

    const full = Array.from({ length: MAX_PROVIDER_FALLBACK_ORDER }, (_, index) => ({
      instanceId: codex,
      model: `model-${index}`,
    }));
    expect(appendFallbackOrderItem(full, { instanceId: claude, model: "extra" })).toHaveLength(
      MAX_PROVIDER_FALLBACK_ORDER,
    );
  });

  it("picks the first unused enabled model as seed", () => {
    const entries: ReadonlyArray<ProviderInstanceEntry> = [
      {
        instanceId: codex,
        driverKind: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        isAvailable: true,
        models: [],
      } as unknown as ProviderInstanceEntry,
    ];
    const models = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>([
      [
        codex,
        [
          { slug: "gpt-5.5", name: "GPT-5.5" },
          { slug: "gpt-5.4", name: "GPT-5.4" },
        ],
      ],
    ]);
    expect(
      pickSeedFallbackSelection(entries, models, [{ instanceId: codex, model: "gpt-5.5" }]),
    ).toEqual({ instanceId: codex, model: "gpt-5.4" });
  });
});
