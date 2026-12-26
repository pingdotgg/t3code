import { describe, expect, it } from "vite-plus/test";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_FALLBACK_POLICY } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  addFallbackSelection,
  clampFallbackPercent,
  moveFallbackSelection,
  providerFallbackDeviceKeyAtom,
  registerProviderFallbackSessionStateAtom,
  removeFallbackSelection,
  updateProviderFallbackPolicy,
} from "./providerFallback.ts";

describe("client-runtime providerFallback", () => {
  it("builds patches for service-wide and per-device overrides", () => {
    const settings = {
      providerFallback: DEFAULT_PROVIDER_FALLBACK_POLICY,
      providerFallbackByDevice: {},
    };
    const custom = { ...DEFAULT_PROVIDER_FALLBACK_POLICY, enabled: true, switchBelowPercent: 10 };
    expect(updateProviderFallbackPolicy(settings, null, custom)).toEqual({
      providerFallback: custom,
    });
    expect(updateProviderFallbackPolicy(settings, "thumb-123", custom)).toEqual({
      providerFallbackByDevice: { "thumb-123": custom },
    });
    expect(updateProviderFallbackPolicy(settings, "thumb-123", null)).toEqual({
      providerFallbackByDevice: { "thumb-123": null },
    });
  });

  it("resolves proofKeyThumbprint ?? sessionId from registered session state atom", () => {
    const envId = EnvironmentId.make("env:fallback-test");
    const sessionAtom = Atom.make<AuthSessionState | null>({
      authenticated: true,
      auth: { policy: "loopback-auto" },
      permissions: {},
      sessionId: "sess-1",
      proofKeyThumbprint: "jkt-abc",
    } as unknown as AuthSessionState);
    registerProviderFallbackSessionStateAtom(() => sessionAtom);
    const registry = AtomRegistry.make();
    expect(registry.get(providerFallbackDeviceKeyAtom(envId))).toBe("jkt-abc");

    registry.set(sessionAtom, {
      authenticated: true,
      auth: { policy: "loopback-auto" },
      permissions: {},
      sessionId: "sess-1",
    } as unknown as AuthSessionState);
    expect(registry.get(providerFallbackDeviceKeyAtom(envId))).toBe("sess-1");
  });

  it("edits ordered selections without duplicates and clamps percentages", () => {
    const first = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    const second = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
    let policy = addFallbackSelection(DEFAULT_PROVIDER_FALLBACK_POLICY, first);
    policy = addFallbackSelection(policy, second);
    policy = addFallbackSelection(policy, first);
    expect(policy.order).toEqual([first, second]);
    policy = moveFallbackSelection(policy, 1, 0);
    expect(policy.order).toEqual([second, first]);
    policy = removeFallbackSelection(policy, 0);
    expect(policy.order).toEqual([first]);
    expect(clampFallbackPercent(-5)).toBe(0);
    expect(clampFallbackPercent(150)).toBe(100);
    expect(clampFallbackPercent(Number.NaN, 5)).toBe(5);
  });
});
