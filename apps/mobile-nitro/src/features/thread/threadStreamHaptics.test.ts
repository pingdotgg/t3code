import { describe, expect, it } from "@effect/vitest";

import { shouldTickStreamHaptic } from "./threadStreamHaptics.logic.ts";

describe("shouldTickStreamHaptic", () => {
  it("ticks immediately when a new assistant message starts streaming", () => {
    expect(
      shouldTickStreamHaptic({
        enabled: true,
        previous: null,
        latest: { id: "msg-1", textLength: 4 },
        lastTickAt: 0,
        now: 100,
      }),
    ).toBe(true);
  });

  it("throttles repeated ticks for the same streaming message", () => {
    expect(
      shouldTickStreamHaptic({
        enabled: true,
        previous: { id: "msg-1", textLength: 4 },
        latest: { id: "msg-1", textLength: 10 },
        lastTickAt: 100,
        now: 350,
      }),
    ).toBe(false);
    expect(
      shouldTickStreamHaptic({
        enabled: true,
        previous: { id: "msg-1", textLength: 4 },
        latest: { id: "msg-1", textLength: 10 },
        lastTickAt: 100,
        now: 420,
      }),
    ).toBe(true);
  });

  it("stays silent when text did not grow or stream ended", () => {
    expect(
      shouldTickStreamHaptic({
        enabled: true,
        previous: { id: "msg-1", textLength: 10 },
        latest: { id: "msg-1", textLength: 10 },
        lastTickAt: 100,
        now: 1000,
      }),
    ).toBe(false);
    expect(
      shouldTickStreamHaptic({
        enabled: true,
        previous: { id: "msg-1", textLength: 10 },
        latest: null,
        lastTickAt: 100,
        now: 1000,
      }),
    ).toBe(false);
  });

  it("stays silent when streaming haptics are disabled", () => {
    expect(
      shouldTickStreamHaptic({
        enabled: false,
        previous: null,
        latest: { id: "msg-1", textLength: 4 },
        lastTickAt: 0,
        now: 100,
      }),
    ).toBe(false);
    expect(
      shouldTickStreamHaptic({
        enabled: false,
        previous: { id: "msg-1", textLength: 4 },
        latest: { id: "msg-1", textLength: 10 },
        lastTickAt: 100,
        now: 1000,
      }),
    ).toBe(false);
  });
});
