import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import plugin from "./withAndroidOptionalObserve.cjs";

const { configureObserve } = plugin;
const settings = "expoAutolinking.useExpoModules()\n";

NodeTest.test("self-hosted APKs exclude Observe before Expo registers native modules", () => {
  const disabled = configureObserve(settings, false);
  NodeAssert.match(disabled, /\["expo-observe"\]\nexpoAutolinking.useExpoModules\(\)/);
  NodeAssert.equal(configureObserve(disabled, false), disabled);
  NodeAssert.equal(configureObserve(disabled, true), settings);
  NodeAssert.throws(() => configureObserve("", false), /autolinking anchor changed/);
});

NodeTest.test("configured diagnostics leave Expo's native module selection intact", () => {
  NodeAssert.equal(configureObserve(settings, true), settings);
});
