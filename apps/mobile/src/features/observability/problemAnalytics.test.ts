import { expect, it, vi } from "vite-plus/test";

import { installProblemAnalytics } from "./problemAnalytics";

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Dimensions: { get: () => ({ width: 400, height: 800 }) },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "2.4.0" } } }));
vi.mock("expo-sqlite/kv-store", () => ({ SQLiteStorage: vi.fn() }));
vi.mock("../../i18n/messages", () => ({ getActiveLocale: () => "de" }));

// The analytics client starts while the app's modules load: a throw there killed every start
// (Gerrit's S23, 2026-12-02: the SDK called crypto.randomUUID, which Hermes does not have).
it("keeps the app starting when the analytics client cannot start", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const start = vi.fn(() => {
    throw new ReferenceError("Property 'crypto' doesn't exist");
  });

  let dispose: (() => void) | undefined;
  expect(() => {
    dispose = installProblemAnalytics(start);
  }).not.toThrow();
  expect(start).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalled();
  expect(() => dispose?.()).not.toThrow();
  warn.mockRestore();
});
