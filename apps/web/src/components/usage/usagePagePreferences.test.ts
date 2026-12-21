import { expect, it } from "vite-plus/test";
import { withRecentCustomWindow } from "@t3tools/client-runtime/state/usage-custom-window";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";

const now = Date.parse("2025-02-01T00:00:00Z");
const window = (day: number) => ({
  sinceTime: `2025-01-0${day}T00:00:00.000Z`,
  untilTime: `2025-01-0${day}T01:00:00.000Z`,
});

it("remembers recent windows through a preset, seeding from an older custom window", () => {
  saveUsagePagePreferences({ metric: "cost", windowDays: 7, customWindow: window(1) });
  expect(readUsagePagePreferences(now).recentCustomWindows).toEqual([window(1)]);
  saveUsagePagePreferences({
    metric: "cost",
    windowDays: 7,
    recentCustomWindows: [window(2), { sinceTime: "invalid", untilTime: "invalid" }, window(1)],
  });
  expect(readUsagePagePreferences(now)).toEqual({
    metric: "cost",
    windowDays: 7,
    recentCustomWindows: [window(2), window(1)],
  });
});

it("keeps the five newest windows, moving a reused one to the front", () => {
  const recent = [1, 2, 3, 4, 5, 6, 3].reduce<ReturnType<typeof withRecentCustomWindow>>(
    (list, day) => withRecentCustomWindow(list, window(day)),
    [],
  );
  expect(recent).toEqual([3, 6, 5, 4, 2].map(window));
});
