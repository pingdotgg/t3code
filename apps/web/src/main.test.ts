import { expect, it, vi } from "vite-plus/test";

vi.mock("./appInit", () => ({ startAppServices: () => ({ load: async () => {} }) }));
vi.mock("./AppRoot", () => ({ AppRoot: () => null }));
vi.mock("./cloud/publicConfig", () => ({
  resolveCloudPublicConfig: () => ({}),
  hasCloudPublicConfig: () => false,
}));
vi.mock("./i18n/runtime", () => ({ whenLocaleReady: async () => {} }));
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

it("releases the early hosted connection when the main module takes over", async () => {
  vi.resetModules();
  const main = Promise.withResolvers<{ startup: Promise<void> }>();
  const started = Promise.withResolvers<void>();
  const release = vi.fn();
  vi.doMock("./main", () => main.promise);
  vi.doMock("./lib/telemetryFleet", () => ({
    startTelemetry() {
      started.resolve();
      return release;
    },
  }));
  vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
  vi.stubEnv("VITE_HTTP_URL", "");
  vi.stubEnv("VITE_WS_URL", "");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: new URL("https://app.t3.codes/env/thread") }),
  );
  try {
    const { boot } = await import("./bootstrap");
    await started.promise;
    expect(release).not.toHaveBeenCalled();
    main.resolve({ startup: Promise.resolve() });
    await boot;
    expect(release).toHaveBeenCalledOnce();
  } finally {
    main.resolve({ startup: Promise.resolve() });
    vi.doUnmock("./lib/telemetryFleet");
    vi.doUnmock("./main");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
