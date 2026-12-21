import { describe, expect, it, vi } from "vite-plus/test";

import { recoverClerkLoadInPlace, subscribeClerkSafeStorageRecovery } from "./clerkLoadFailure";

describe("recoverClerkLoadInPlace", () => {
  it("retries getEntryChunks in place when Clerk is in error status and resolves true once loaded", async () => {
    const clerk = {
      loaded: false,
      status: "error" as "error" | "ready",
      getEntryChunks: vi.fn(async () => {
        clerk.loaded = true;
        clerk.status = "ready";
      }),
    };

    await expect(recoverClerkLoadInPlace(clerk)).resolves.toBe(true);
    expect(clerk.getEntryChunks).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent recovery attempts for the same Clerk instance", async () => {
    const deferred = Promise.withResolvers<void>();
    const clerk = {
      loaded: false,
      status: "error" as "error" | "ready",
      getEntryChunks: vi.fn(async () => {
        await deferred.promise;
        clerk.loaded = true;
        clerk.status = "ready";
      }),
    };

    const first = recoverClerkLoadInPlace(clerk);
    const second = recoverClerkLoadInPlace(clerk);
    deferred.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(clerk.getEntryChunks).toHaveBeenCalledTimes(1);
  });

  it("does not retry when Clerk is already loaded, still loading, or lacks getEntryChunks", async () => {
    const getEntryChunks = vi.fn(async () => undefined);

    await expect(
      recoverClerkLoadInPlace({ loaded: true, status: "ready", getEntryChunks }),
    ).resolves.toBe(true);
    await expect(
      recoverClerkLoadInPlace({ loaded: false, status: "loading", getEntryChunks }),
    ).resolves.toBe(false);
    await expect(recoverClerkLoadInPlace({ loaded: false, status: "error" })).resolves.toBe(false);
    expect(getEntryChunks).not.toHaveBeenCalled();
  });

  it("returns false and allows a later retry when getEntryChunks fails or leaves Clerk unloaded", async () => {
    let attempt = 0;
    const clerk = {
      loaded: false,
      status: "error" as "error" | "ready",
      getEntryChunks: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("still locked");
        clerk.loaded = true;
        clerk.status = "ready";
      }),
    };

    await expect(recoverClerkLoadInPlace(clerk)).resolves.toBe(false);
    await expect(recoverClerkLoadInPlace(clerk)).resolves.toBe(true);
    expect(clerk.getEntryChunks).toHaveBeenCalledTimes(2);
  });
});

describe("subscribeClerkSafeStorageRecovery", () => {
  it("retries failed Clerk loads when safe storage becomes available and unsubscribes cleanly", async () => {
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn(() => {
      listener = undefined;
    });
    const clerk = {
      loaded: false,
      status: "loading" as "loading" | "error" | "ready",
      getEntryChunks: vi.fn(async () => {
        clerk.loaded = true;
        clerk.status = "ready";
      }),
    };

    const dispose = subscribeClerkSafeStorageRecovery(clerk, (cb) => {
      listener = cb;
      return unsubscribe;
    });
    expect(dispose).toBe(unsubscribe);

    // No-op while Clerk is still loading.
    listener?.();
    await Promise.resolve();
    expect(clerk.getEntryChunks).not.toHaveBeenCalled();

    // Once Clerk is in error state, safe-storage availability triggers in-place recovery.
    clerk.status = "error";
    listener?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(clerk.getEntryChunks).toHaveBeenCalledTimes(1);
    expect(clerk.loaded).toBe(true);

    dispose?.();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
