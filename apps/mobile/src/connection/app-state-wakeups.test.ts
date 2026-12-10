import { describe, expect, it } from "@effect/vitest";

import { mobileApplicationActiveWakeup } from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it.each([
    ["inactive without background", null, 5_000, null, null],
    ["background just under 10 s", 0, 9_999, null, "application-active-probe"],
    ["background of 10 s or more", 0, 10_000, null, "application-active-long"],
    ["long background the app held open", 20_000, 200_000, 620_000, "application-active-probe"],
    ["long background after the hold ended", 20_000, 700_000, 620_000, "application-active-long"],
  ] as const)("%s", (_case, backgroundedAtMs, activeAtMs, heldUntilMs, expected) => {
    expect(mobileApplicationActiveWakeup(backgroundedAtMs, activeAtMs, heldUntilMs)).toBe(expected);
  });
});
