import { DEFAULT_CLIENT_SETTINGS } from "@l3tools/contracts";
import { LEGACY_WEB_STORAGE_PREFIX } from "@l3tools/shared/legacyT3";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("copies legacy settings only when the current key is absent", async () => {
    const { localStorage } = getTestWindow();
    const legacySettings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" };
    const serializedLegacy = JSON.stringify(legacySettings);
    const legacyKey = `${LEGACY_WEB_STORAGE_PREFIX}client-settings:v1`;
    localStorage.setItem(legacyKey, serializedLegacy);
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    expect(readBrowserClientSettings()).toEqual(legacySettings);
    expect(JSON.parse(localStorage.getItem("l3code:client-settings:v1") ?? "null")).toEqual(
      legacySettings,
    );

    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
    expect(readBrowserClientSettings()?.timestampFormat).toBe("24-hour");
    expect(localStorage.getItem(legacyKey)).toBe(serializedLegacy);
  });

  it.each(["not-json", '{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("l3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "l3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("l3code:client-settings:v1")).toBe(value);
    },
  );

  it("preserves saved settings across a transient read failure", async () => {
    const testWindow = getTestWindow();
    const settings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
    testWindow.localStorage.setItem("l3code:client-settings:v1", JSON.stringify(settings));
    const write = vi.spyOn(testWindow.localStorage, "setItem");
    const failure = new Error("storage unavailable");
    vi.spyOn(testWindow.localStorage, "getItem").mockImplementationOnce(() => {
      throw failure;
    });
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

    expect(() => readBrowserClientSettings()).toThrow(
      expect.objectContaining({
        _tag: "LocalStorageOperationError",
        operation: "read",
        storageKey: "l3code:client-settings:v1",
        cause: failure,
      }),
    );
    expect(readBrowserClientSettings()).toEqual(settings);
    expect(write).not.toHaveBeenCalled();
  });
});
