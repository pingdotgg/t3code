import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetModelCatalogRefreshCooldownForTests,
  MODEL_CATALOG_REFRESH_COOLDOWN_MS,
  refreshModelCatalogWithCooldown,
} from "./ProviderModelPicker.logic";

describe("refreshModelCatalogWithCooldown", () => {
  afterEach(() => {
    vi.useRealTimers();
    __resetModelCatalogRefreshCooldownForTests();
  });

  it("skips duplicate refreshes per environment within the 60s cooldown and deduplicates concurrent runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");

    let resolveInFlight: (() => void) | undefined;
    const refreshA = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveInFlight = () => resolve("ok-a");
        }),
    );
    const refreshB = vi.fn(async () => "ok-b");

    const firstA = refreshModelCatalogWithCooldown(envA, refreshA);
    const concurrentA = refreshModelCatalogWithCooldown(envA, refreshA);
    expect(await concurrentA).toBeUndefined();
    expect(refreshA).toHaveBeenCalledTimes(1);

    resolveInFlight?.();
    expect(await firstA).toBe("ok-a");

    // Within cooldown for envA, another open is skipped while envB still runs independently.
    vi.advanceTimersByTime(MODEL_CATALOG_REFRESH_COOLDOWN_MS - 1);
    expect(await refreshModelCatalogWithCooldown(envA, refreshA)).toBeUndefined();
    expect(refreshA).toHaveBeenCalledTimes(1);
    expect(await refreshModelCatalogWithCooldown(envB, refreshB)).toBe("ok-b");
    expect(refreshB).toHaveBeenCalledTimes(1);

    // Once the 60s window expires, envA refreshes again.
    vi.advanceTimersByTime(1);
    const refreshA2 = vi.fn(async () => "ok-a-2");
    expect(await refreshModelCatalogWithCooldown(envA, refreshA2)).toBe("ok-a-2");
    expect(refreshA2).toHaveBeenCalledTimes(1);
  });
});
