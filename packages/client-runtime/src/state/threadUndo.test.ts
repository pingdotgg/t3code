import { describe, expect, it } from "vite-plus/test";

import { planThreadUndo } from "./threadUndo.ts";

describe("planThreadUndo", () => {
  it("re-settles a snoozed settled thread at its original settle time", () => {
    expect(
      planThreadUndo("snooze", {
        settledOverride: "settled",
        settledAt: "2026-11-01T00:00:00.000Z",
      }),
    ).toEqual([
      { action: "unsnooze" },
      { action: "settle", settledAt: "2026-11-01T00:00:00.000Z" },
    ]);
  });

  it("only wakes a snoozed thread that was not settled", () => {
    expect(planThreadUndo("snooze", { settledOverride: null, settledAt: null })).toEqual([
      { action: "unsnooze" },
    ]);
  });
});
