import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(state?: string) => void>>(),
  collections: 0,
  imageCacheClears: 0,
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (event: string, listener: (state?: string) => void) => {
      const listeners = mocks.listeners.get(event) ?? new Set();
      listeners.add(listener);
      mocks.listeners.set(event, listeners);
      return { remove: () => listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnUI: () => {
    mocks.collections += 1;
  },
}));
vi.mock("expo-image", () => ({
  Image: {
    clearMemoryCache: () => {
      mocks.imageCacheClears += 1;
      return Promise.resolve(true);
    },
  },
}));

import { installUiRuntimeMemoryWarningGc } from "./useUiRuntimeMemoryWarningGc";

const emit = (event: string, state?: string) =>
  mocks.listeners.get(event)?.forEach((listener) => listener(state));

it("collects the worklet runtime and clears the image memory cache on a memory warning and on leaving the app", async () => {
  const uninstall = installUiRuntimeMemoryWarningGc();
  emit("memoryWarning");
  emit("change", "inactive");
  emit("change", "background");
  await vi.dynamicImportSettled();
  expect(mocks.collections).toBe(2);
  expect(mocks.imageCacheClears).toBe(2);

  uninstall();
  emit("memoryWarning");
  emit("change", "background");
  await vi.dynamicImportSettled();
  expect(mocks.collections).toBe(2);
  expect(mocks.imageCacheClears).toBe(2);
});
