import { describe, expect, it } from "vite-plus/test";

import { planThreadUndo } from "./threadUndo.ts";

describe("planThreadUndo", () => {
  const snoozedUntil = "2026-12-04T09:00:00.000Z";

  it("hides a thread again after undoing a snooze that unhid it", () => {
    expect(planThreadUndo("snooze", { hiddenAt: "2026-12-03T09:00:00.000Z" })).toEqual([
      { action: "hide" },
    ]);
    expect(planThreadUndo("snooze", { hiddenAt: null })).toEqual([{ action: "unsnooze" }]);
  });

  it("restores the pin, settlement or snooze that hiding cleared", () => {
    expect(
      planThreadUndo("hide", { pinnedAt: "2026-12-03T09:00:00.000Z", pinOrderKey: "a" }),
    ).toEqual([{ action: "unhide" }, { action: "pin", orderKey: "a" }]);
    expect(
      planThreadUndo("hide", {
        settledOverride: "settled",
        settledAt: "2026-12-02T09:00:00.000Z",
      }),
    ).toEqual([{ action: "unhide" }, { action: "settle", settledAt: "2026-12-02T09:00:00.000Z" }]);
    expect(planThreadUndo("hide", { snoozedUntil })).toEqual([
      { action: "unhide" },
      { action: "snooze", snoozedUntil },
    ]);
    expect(planThreadUndo("hide", { activeOrderKey: "m" })).toEqual([{ action: "unhide" }]);
  });
});
