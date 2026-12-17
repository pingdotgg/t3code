import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { applySonderDefaultOnce, readThemePreference } from "./useTheme";

const SONDER_DEFAULT_KEY = "biscuit:sonder-default:v1";

function stubStorage(initial: Record<string, string>) {
  const store = { ...initial };
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => void (store[key] = value),
      removeItem: (key: string) => void delete store[key],
    },
    matchMedia: () => ({ matches: false }),
  });
  return store;
}

describe("Sonder default theme", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("switches to Sonder once, keeps the appearance mode, then leaves later picks alone", () => {
    const store = stubStorage({ "t3code:theme": "dark" });

    applySonderDefaultOnce();
    expect(store["t3code:theme"]).toBe("sonder");
    expect(store["t3code:theme-appearance-mode"]).toBe("dark");
    expect(store[SONDER_DEFAULT_KEY]).toBe("1");

    store["t3code:theme"] = "grove";
    applySonderDefaultOnce();
    expect(store["t3code:theme"]).toBe("grove");
  });

  it("follows the system when no preference was stored", () => {
    const store = stubStorage({});

    applySonderDefaultOnce();
    expect(readThemePreference()).toBe("sonder");
    expect(store["t3code:theme-appearance-mode"]).toBe("system");
  });
});
