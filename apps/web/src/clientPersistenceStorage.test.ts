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
  it("keeps Better T3 settings when the desktop app drops settings it does not know", async () => {
    getTestWindow();
    const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
    const { readDesktopClientSettings, writeDesktopClientSettings } =
      await import("./clientPersistenceStorage");
    let saved = DEFAULT_CLIENT_SETTINGS;
    const bridge = {
      getClientSettings: async () => saved,
      setClientSettings: async (settings: typeof saved) => {
        saved = {
          ...settings,
          usageDither: DEFAULT_CLIENT_SETTINGS.usageDither,
          boringSidebarStatusSections: DEFAULT_CLIENT_SETTINGS.boringSidebarStatusSections,
          finishedStepMarks: DEFAULT_CLIENT_SETTINGS.finishedStepMarks,
        };
      },
    };
    const own = {
      usageDither: !DEFAULT_CLIENT_SETTINGS.usageDither,
      boringSidebarStatusSections: !DEFAULT_CLIENT_SETTINGS.boringSidebarStatusSections,
      finishedStepMarks: "icons" as const,
    };
    await writeDesktopClientSettings(bridge, { ...DEFAULT_CLIENT_SETTINGS, ...own });

    expect(await readDesktopClientSettings(bridge)).toMatchObject(own);
  });

  it.each(['{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );
});
