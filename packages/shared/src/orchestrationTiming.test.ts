import { ProviderInstanceId } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { deriveSubagentElapsedMs, formatDuration } from "./orchestrationTiming.ts";
import {
  formatDuration as formatDurationCopy,
  formatLiveDuration,
} from "./orchestrationTimingCopy.ts";
import "./testing/i18n.ts";
import { resetCreditChoices } from "./usageLimitsCopy.ts";

describe("formatDuration", () => {
  it.each([
    [736_000, "12m 16s"],
    [3_660_000, "1h 1m 0s"],
  ])("formats %i milliseconds as %s", (durationMs, expected) => {
    expect(formatDuration(durationMs)).toBe(expected);
  });
});

describe("formatLiveDuration", () => {
  it("keeps the locale's digits from ten seconds on", () => {
    expect(formatLiveDuration(9_000, mSource, "ar-EG")).toBe("٩٫٠s");
    expect(formatLiveDuration(12_000, mSource, "ar-EG")).toBe("١٢s");
  });
});

describe("formatDuration for display", () => {
  it.each([
    [4_200, "de", "4,2s"],
    [4_000, "de", "4s"],
    [3_605_000, "ar-EG", "١h ٥s"],
    [3_600_000_000, "en", "1000h"],
  ])("formats %i milliseconds in %s as %s", (durationMs, locale, expected) => {
    expect(formatDurationCopy(durationMs, mSource, locale)).toBe(expected);
  });
});

describe("deriveSubagentElapsedMs", () => {
  const startedAt = "2026-09-21T12:00:00.000Z";
  const completedAt = "2026-09-21T12:00:10.000Z";
  const now = Date.parse("2026-09-21T13:00:00.000Z");
  it.each(["completed"] as const)(
    "does not count the age of %s work with unknown completion timing",
    (status) => {
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt: null }, now)).toBeNull();
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt }, now)).toBe(10_000);
    },
  );
  it("counts a resumed activation despite a stale previous completion timestamp", () => {
    expect(deriveSubagentElapsedMs({ status: "running", startedAt, completedAt }, now)).toBe(
      3_600_000,
    );
    expect(
      deriveSubagentElapsedMs({ status: "running", startedAt: null, completedAt: null }, now),
    ).toBeNull();
  });
});

describe("resetCreditChoices", () => {
  it("keeps the banked count in the same digits as the expiry", () => {
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    const [choice] = resetCreditChoices(
      { availableCount: 3, nextExpiresAt: "2026-09-23T17:00:00.000Z" },
      { instanceId: ProviderInstanceId.make("codex") },
      now,
      false,
      mSource,
      "ar-EG",
    );
    expect(choice?.summary).toBe("٣ reset credits banked · next expires in ٢d ٥h");
  });
});
