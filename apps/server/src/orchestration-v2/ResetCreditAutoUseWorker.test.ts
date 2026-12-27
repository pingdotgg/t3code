import { describe, expect, it } from "vite-plus/test";

import { shouldAutoUseResetCredit } from "./ResetCreditAutoUseWorker.ts";

const limitResetAt = "2026-12-25T12:00:00.000Z";
const credits = (nextExpiresAt?: string) => ({
  availableCount: 1,
  ...(nextExpiresAt ? { nextExpiresAt } : {}),
});

describe("shouldAutoUseResetCredit", () => {
  it("spends a credit only when the mode and the credit allow it", () => {
    expect(shouldAutoUseResetCredit("off", credits(), limitResetAt)).toBe(false);
    expect(shouldAutoUseResetCredit("whenLimited", { availableCount: 0 }, limitResetAt)).toBe(
      false,
    );
    expect(shouldAutoUseResetCredit("whenLimited", credits(), null)).toBe(true);
  });

  it("before expiry, spends only a credit that lapses before the limit refills", () => {
    expect(
      shouldAutoUseResetCredit("beforeExpiry", credits("2026-12-25T08:59:00.000Z"), limitResetAt),
    ).toBe(true);
    expect(
      shouldAutoUseResetCredit("beforeExpiry", credits("2026-12-31T00:00:00.000Z"), limitResetAt),
    ).toBe(false);
    expect(shouldAutoUseResetCredit("beforeExpiry", credits(), limitResetAt)).toBe(false);
    expect(
      shouldAutoUseResetCredit("beforeExpiry", credits("2026-12-25T08:59:00.000Z"), null),
    ).toBe(false);
  });
});
