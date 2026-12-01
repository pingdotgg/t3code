import { expect, it } from "vite-plus/test";
import plugin from "./withAndroidOptionalObserve.cjs";

const { configureObserve } = plugin;
const settings = "expoAutolinking.useExpoModules()\n";

it("self-hosted APKs exclude Observe before Expo registers native modules", () => {
  const disabled = configureObserve(settings, false);
  expect(disabled).toMatch(/\["expo-observe"\]\nexpoAutolinking.useExpoModules\(\)/);
  expect(configureObserve(disabled, false)).toBe(disabled);
  expect(configureObserve(disabled, true)).toBe(settings);
  expect(() => configureObserve("", false)).toThrow(/autolinking anchor changed/);
});

it("configured diagnostics leave Expo's native module selection intact", () => {
  expect(configureObserve(settings, true)).toBe(settings);
});
