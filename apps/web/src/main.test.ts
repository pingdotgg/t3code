import { expect, it, vi } from "vite-plus/test";

vi.mock("./appInit", () => ({ startAppServices: () => ({ load: async () => {} }) }));
vi.mock("./AppRoot", () => ({ AppRoot: () => null }));
vi.mock("./cloud/publicConfig", () => ({
  resolveCloudPublicConfig: () => ({}),
  hasCloudPublicConfig: () => false,
}));
const whenLocaleReady = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./i18n/runtime", () => ({ whenLocaleReady }));
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: () => {} }) } }));

// Boots the entry in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  vi.resetModules();
  const reload = vi.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => sessionStorage.set(key, value),
      removeItem: (key: string) => sessionStorage.delete(key),
    },
    location: { reload },
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    return reload;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("reloads only once when a lazy chunk fails after every boot", async () => {
  const sessionStorage = new Map<string, string>();

  expect(await bootThenFailLazyChunk(sessionStorage)).toHaveBeenCalledTimes(1);
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
});

it("holds the hosted connection while the app starts, then releases it", async () => {
  vi.resetModules();
  const startup = Promise.withResolvers<void>();
  const release = vi.fn();
  const startHostedConnection = vi.fn(() => release);
  vi.doMock("./connection/startHostedConnection", () => ({ startHostedConnection }));
  whenLocaleReady.mockReturnValueOnce(startup.promise);
  vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: new URL("https://app.t3.codes/env/thread") }),
  );
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { boot } = await import("./bootstrap");
    await vi.dynamicImportSettled();
    expect(startHostedConnection).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    startup.resolve();
    await boot;
    expect(release).toHaveBeenCalledOnce();
  } finally {
    startup.resolve();
    vi.doUnmock("./connection/startHostedConnection");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
