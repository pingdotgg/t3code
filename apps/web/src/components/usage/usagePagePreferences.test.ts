import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { afterEach, expect, it } from "vite-plus/test";

import { removeLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";

const key = "t3code:usage-page-preferences:v1";
const previous = { metric: "tokens", windowDays: 7, hiddenProviders: ["codex"] } as const;
afterEach(() => removeLocalStorageItem(key));

it("keeps the environment filter when another Usage preference changes", () => {
  saveUsagePagePreferences(previous);
  const hiddenEnvironmentIds = [EnvironmentId.make("second")];
  saveUsagePagePreferences({ hiddenEnvironmentIds });
  saveUsagePagePreferences({ windowDays: 30 });
  expect(readUsagePagePreferences()).toEqual({ ...previous, windowDays: 30, hiddenEnvironmentIds });
});

it("discards invalid machine IDs without resetting other Usage preferences", () => {
  setLocalStorageItem(
    key,
    { ...previous, hiddenEnvironmentIds: ["second", "", 42] },
    Schema.Unknown,
  );
  expect(readUsagePagePreferences()).toEqual({ ...previous, hiddenEnvironmentIds: ["second"] });
  setLocalStorageItem(key, { ...previous, hiddenEnvironmentIds: false }, Schema.Unknown);
  expect(readUsagePagePreferences()).toEqual({ ...previous, hiddenEnvironmentIds: [] });
});
