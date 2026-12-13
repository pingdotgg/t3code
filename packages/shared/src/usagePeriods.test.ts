// oxlint-disable effecttsgo/global-date -- This fixture anchors a calendar year across leap day.
import { expect, it } from "vite-plus/test";
import {
  usageDateRange,
  usagePeriod,
  usagePresetWindow,
  usageShownWindow,
} from "./usagePeriods.ts";

it("uses a full calendar day for a one-day selection and a rolling interval for 24 hours", () => {
  const now = new Date("2024-03-11T12:34:59.000Z");
  const range = usageDateRange("2024-02-29", "2024-02-29", now);
  expect(range).toMatchObject({
    sinceDay: "2024-02-29",
    untilDay: "2024-02-29",
    resolution: "day",
  });
  expect(range?.sinceTime).toBeUndefined();
  expect(usageDateRange("2024-02-30", "2024-03-01", now)).toBeNull();
  expect(usageDateRange("2024-03-05", "2024-03-04", now)).toBeNull();
  expect(usageDateRange("2024-03-05", "2024-03-20", now)).toBeNull();
  expect(usagePresetWindow(1, now)).toMatchObject({
    resolution: "hour",
    sinceTime: "2024-03-10T12:34:00.000Z",
    untilTime: "2024-03-11T12:34:00.000Z",
  });
});
it("shows an all-time window from the earliest day with usage", () => {
  const all = usagePresetWindow("all", new Date("2024-03-11T12:34:59.000Z"));
  expect(usageShownWindow(all, undefined, "2023-05-02", "2022-01-09").sinceDay).toBe("2022-01-09");
  expect(usageShownWindow(all, all.sinceDay).sinceDay).toBe(all.untilDay);
  const week = usagePresetWindow(7);
  expect(usageShownWindow(week, "2020-01-01")).toBe(week);
});
it("uses a rolling calendar year through leap day", () => {
  const w = usagePeriod("year", new Date("2024-03-12T12:00:00Z"));
  expect(w.sinceDay).toBe("2023-03-13");
});
