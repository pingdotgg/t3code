import type { ServerProviderUsageWindow } from "@t2code/contracts/providerUsageLimits";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { refillLabel, resetLabels } from "./limitLabels.ts";

const now = Date.parse("2026-11-27T12:00:00.000Z");
const windowResetting = (resetsAt: string | undefined) =>
  ({
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 40,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }) as ServerProviderUsageWindow;

describe("resetLabels", () => {
  it("counts down to a future reset", () => {
    expect(resetLabels(windowResetting("2026-11-28T14:30:00.000Z"), now, mFallback)).toEqual({
      full: "resets in 1d 2h",
      compact: "1d 2h",
    });
  });

  it("says a passed reset happens now and a reset under a minute away is momentary", () => {
    expect(resetLabels(windowResetting("2026-11-27T11:00:00.000Z"), now, mFallback)?.compact).toBe(
      "resets now",
    );
    expect(resetLabels(windowResetting("2026-11-27T12:00:30.000Z"), now, mFallback)?.full).toBe(
      "Resets momentarily",
    );
  });
});

it("labels the next refill with its share of the pool", () => {
  expect(refillLabel(windowResetting("2026-11-27T15:05:00.000Z"), now, 25, mSource)).toBe(
    "+25% in 3h 5m",
  );
});
