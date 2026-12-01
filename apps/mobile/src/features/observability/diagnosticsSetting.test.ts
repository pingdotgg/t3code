import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const loadPreferences = vi.fn<() => Promise<unknown>>();

vi.mock("../../persistence/imperative", () => ({
  loadPreferences: () => loadPreferences(),
}));

function preferencesReadBy(onRead: () => void, value: boolean | undefined) {
  return {
    get connectionTracesEnabled() {
      onRead();
      return value;
    },
  };
}

async function loadSetting(stored: boolean | undefined) {
  const read = Promise.withResolvers<void>();
  loadPreferences.mockResolvedValue(preferencesReadBy(read.resolve, stored));
  vi.resetModules();
  const setting = await import("./diagnosticsSetting");
  await read.promise;
  return setting;
}

beforeEach(() => {
  loadPreferences.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("connectionTracesEnabled", () => {
  it("is off before the saved preference has loaded", async () => {
    loadPreferences.mockReturnValue(new Promise(() => {}));
    vi.resetModules();
    const { connectionTracesEnabled } = await import("./diagnosticsSetting");

    expect(connectionTracesEnabled()).toBe(false);
  });

  it("stays off when no preference was ever saved", async () => {
    const { connectionTracesEnabled } = await loadSetting(undefined);

    expect(connectionTracesEnabled()).toBe(false);
  });

  it("stays off when the saved preference is off", async () => {
    const { connectionTracesEnabled } = await loadSetting(false);

    expect(connectionTracesEnabled()).toBe(false);
  });

  it("turns on when the saved preference is on", async () => {
    const { connectionTracesEnabled } = await loadSetting(true);

    expect(connectionTracesEnabled()).toBe(true);
  });

  it("stays off when the saved preference cannot be read", async () => {
    const warned = Promise.withResolvers<void>();
    vi.spyOn(console, "warn").mockImplementation(() => warned.resolve());
    loadPreferences.mockRejectedValue(new Error("storage unavailable"));
    vi.resetModules();
    const { connectionTracesEnabled } = await import("./diagnosticsSetting");
    await warned.promise;

    expect(connectionTracesEnabled()).toBe(false);
  });
});

describe("isConnectionTracesPreferenceOn", () => {
  it.each([
    { stored: undefined, expected: false },
    { stored: false, expected: false },
    { stored: true, expected: true },
  ])("is $expected for a stored preference of $stored", async ({ stored, expected }) => {
    loadPreferences.mockReturnValue(new Promise(() => {}));
    vi.resetModules();
    const { isConnectionTracesPreferenceOn } = await import("./diagnosticsSetting");

    expect(isConnectionTracesPreferenceOn(stored)).toBe(expected);
  });
});
