import { describe, expect, it } from "@effect/vitest";

import { oversizedSessionMessage } from "./oversizedSession.ts";

describe("oversizedSessionMessage", () => {
  it("maps a window-exceeding provider.invalid-request to the actionable message", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 8_700_000,
        windowTokens: 1_000_000,
      }),
    ).toBe(
      "This session has grown past the model's context window " +
        "(8,700,000 tokens used of 1,000,000). " +
        "Fork from an earlier completed run or start a fresh thread; " +
        "retrying this run will fail the same way.",
    );
  });

  it("fires exactly at the window boundary", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 200_000,
        windowTokens: 200_000,
      }),
    ).not.toBeNull();
  });

  it("ignores cumulative totals when the last step fits the window", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 80_000,
        windowTokens: 200_000,
      }),
    ).toBeNull();
  });

  it("leaves other rejections alone", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.rate-limit",
        lastStepTokens: 8_700_000,
        windowTokens: 1_000_000,
      }),
    ).toBeNull();
    expect(
      oversizedSessionMessage({
        errorType: "InvalidRequestError",
        lastStepTokens: 8_700_000,
        windowTokens: 1_000_000,
      }),
    ).toBeNull();
  });

  it("leaves below-window requests alone", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 50_000,
        windowTokens: 1_000_000,
      }),
    ).toBeNull();
  });

  it("leaves unknown, zero, and step-less failures alone", () => {
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 8_700_000,
        windowTokens: undefined,
      }),
    ).toBeNull();
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: 8_700_000,
        windowTokens: 0,
      }),
    ).toBeNull();
    expect(
      oversizedSessionMessage({
        errorType: "provider.invalid-request",
        lastStepTokens: undefined,
        windowTokens: 1_000_000,
      }),
    ).toBeNull();
  });
});
