import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(state?: string) => void>>(),
  collections: 0,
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

import { installUiRuntimeMemoryWarningGc } from "./useUiRuntimeMemoryWarningGc";

const emit = (event: string, state?: string) =>
  mocks.listeners.get(event)?.forEach((listener) => listener(state));

it("collects the worklet runtime on a memory warning and on leaving the app", () => {
  const uninstall = installUiRuntimeMemoryWarningGc();
  emit("memoryWarning");
  emit("change", "inactive");
  emit("change", "background");
  expect(mocks.collections).toBe(2);

  uninstall();
  emit("memoryWarning");
  emit("change", "background");
  expect(mocks.collections).toBe(2);
});
