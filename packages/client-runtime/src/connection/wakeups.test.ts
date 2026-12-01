import { describe, expect, it } from "@effect/vitest";

import { type ConnectionWakeup, shouldResubscribeAfterWakeup } from "./wakeups.ts";

describe("shouldResubscribeAfterWakeup", () => {
  // Mobile resumes are probed by the supervisor, which replaces a dead socket and so resubscribes.
  it.each<[ConnectionWakeup, boolean]>([
    ["application-active", true],
    ["application-active-probe", false],
    ["application-active-long", false],
    ["application-focused", false],
    ["credentials-changed", false],
    ["network-changed", false],
  ])("%s resubscribes: %s", (wakeup, expected) => {
    expect(shouldResubscribeAfterWakeup(wakeup)).toBe(expected);
  });
});
