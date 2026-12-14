import { describe, expect, it, vi } from "vite-plus/test";

import {
  isPrivacyModeEnabled,
  isSensitiveBranchName,
  persistPrivacyMode,
  PRIVACY_MODE_STORAGE_KEY,
  readPersistedPrivacyMode,
  setPrivacyModeEnabled,
  subscribePrivacyMode,
  syncPrivacyModeDocumentAttribute,
} from "./privacyMode";

function fakeStorage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: vi.fn(() => value),
    setItem: vi.fn((_key: string, next: string) => {
      value = next;
    }),
  };
}

describe("privacy mode store", () => {
  it("restores only an explicit on value, even when storage throws", () => {
    expect(readPersistedPrivacyMode(fakeStorage("1"))).toBe(true);
    expect(readPersistedPrivacyMode(fakeStorage("0"))).toBe(false);
    expect(readPersistedPrivacyMode(fakeStorage(null))).toBe(false);
    expect(readPersistedPrivacyMode(null)).toBe(false);
    expect(
      readPersistedPrivacyMode({
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {},
      }),
    ).toBe(false);
  });

  it("restores the stored value at module load, before anything renders", async () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => (key === PRIVACY_MODE_STORAGE_KEY ? "1" : null),
      setItem: () => {},
    });
    vi.stubGlobal("document", { documentElement: { dataset } });
    using _restore = {
      [Symbol.dispose]() {
        vi.unstubAllGlobals();
        setPrivacyModeEnabled(false);
      },
    };
    vi.resetModules();

    const reloaded = await import("./privacyMode");
    expect(reloaded.isPrivacyModeEnabled()).toBe(true);
    // The root attribute already matches, so the first paint is masked.
    expect(dataset.privacyMode).toBe("on");
  });

  it("mirrors the toggle onto the root data attribute and clears it on exit", () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal("document", { documentElement: { dataset } });
    using _restore = {
      [Symbol.dispose]() {
        vi.unstubAllGlobals();
        setPrivacyModeEnabled(false);
      },
    };

    setPrivacyModeEnabled(false);
    setPrivacyModeEnabled(true);
    expect(dataset.privacyMode).toBe("on");
    setPrivacyModeEnabled(false);
    expect(dataset.privacyMode).toBeUndefined();

    // The helper is idempotent and safe to call directly.
    syncPrivacyModeDocumentAttribute(true);
    expect(dataset.privacyMode).toBe("on");
    syncPrivacyModeDocumentAttribute(false);
    expect(dataset.privacyMode).toBeUndefined();
  });

  it("keeps the in-memory toggle when storage refuses to write", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    });
    using _restore = {
      [Symbol.dispose]() {
        vi.unstubAllGlobals();
        setPrivacyModeEnabled(false);
      },
    };
    expect(() => setPrivacyModeEnabled(true)).not.toThrow();
    expect(isPrivacyModeEnabled()).toBe(true);
  });

  it("persists the toggle and tells subscribers", () => {
    const storage = fakeStorage();
    persistPrivacyMode(storage, true);
    expect(storage.setItem).toHaveBeenCalledWith(PRIVACY_MODE_STORAGE_KEY, "1");
    persistPrivacyMode(storage, false);
    expect(storage.setItem).toHaveBeenLastCalledWith(PRIVACY_MODE_STORAGE_KEY, "0");

    const listener = vi.fn();
    const unsubscribe = subscribePrivacyMode(listener);
    using _reset = {
      [Symbol.dispose]() {
        unsubscribe();
        setPrivacyModeEnabled(false);
      },
    };
    setPrivacyModeEnabled(true);
    expect(isPrivacyModeEnabled()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    // Setting the same value again is not a change.
    setPrivacyModeEnabled(true);
    expect(listener).toHaveBeenCalledTimes(1);
    setPrivacyModeEnabled(false);
    expect(isPrivacyModeEnabled()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("treats only non-default branch names as privacy-sensitive", () => {
    expect(isSensitiveBranchName(null)).toBe(false);
    expect(isSensitiveBranchName(undefined)).toBe(false);
    expect(isSensitiveBranchName("   ")).toBe(false);
    expect(isSensitiveBranchName("main")).toBe(false);
    expect(isSensitiveBranchName("master")).toBe(false);
    expect(isSensitiveBranchName("origin/main")).toBe(false);
    expect(isSensitiveBranchName("upstream/master")).toBe(false);
    expect(isSensitiveBranchName("refs/heads/main")).toBe(false);
    expect(isSensitiveBranchName("refs/remotes/origin/main")).toBe(false);

    expect(isSensitiveBranchName("lg/log-autofix-20261214-19")).toBe(true);
    expect(isSensitiveBranchName("lg/main")).toBe(true);
    expect(isSensitiveBranchName("feat/privacy-mask")).toBe(true);
    expect(isSensitiveBranchName("release/2026.12")).toBe(true);
  });
});
