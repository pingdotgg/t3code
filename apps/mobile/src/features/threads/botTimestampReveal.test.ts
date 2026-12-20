import { describe, expect, it } from "vite-plus/test";

import {
  BOT_TIMESTAMP_MAX_OVERDRAG,
  BOT_TIMESTAMP_REVEAL_WIDTH,
  computeBotTimestampDragOffset,
  computeBotTimestampOpacity,
  decideBotTimestampTouchMove,
  formatBotSwipeTimestampParts,
  isBotTimestampEdgeGuardedTouch,
  resolveBotDeviceLocale,
} from "./botTimestampReveal";

describe("isBotTimestampEdgeGuardedTouch", () => {
  it("guards left and right screen edges on standard phones so system back and edge drawer win", () => {
    const phone = {
      paneWidth: 412,
      windowWidth: 412,
      safeLeft: 0,
      safeRight: 0,
      drawerEdge: "right" as const,
    };
    expect(isBotTimestampEdgeGuardedTouch({ ...phone, x: 18, absoluteX: 18 })).toBe(true);
    expect(isBotTimestampEdgeGuardedTouch({ ...phone, x: 390, absoluteX: 390 })).toBe(true);
    expect(isBotTimestampEdgeGuardedTouch({ ...phone, x: 260, absoluteX: 260 })).toBe(false);
  });

  it("allows right-side bubble drags inside a Fold 8 cover pane separated from the screen edge by the vertical rail", () => {
    // Fold 8 cover (475dp) with 72dp right vertical rail leaves 403dp for the chat pane.
    const foldCover = {
      paneWidth: 403,
      windowWidth: 475,
      safeLeft: 0,
      safeRight: 0,
      drawerEdge: null,
    };
    // Touching near the right side of the chat pane (x=380) is 95dp away from the physical right screen edge.
    expect(isBotTimestampEdgeGuardedTouch({ ...foldCover, x: 380, absoluteX: 380 })).toBe(false);
    // Touching the left screen edge still yields to system back.
    expect(isBotTimestampEdgeGuardedTouch({ ...foldCover, x: 20, absoluteX: 20 })).toBe(true);
  });
});

describe("decideBotTimestampTouchMove", () => {
  it("yields to vertical scroll, rightward swipe, and active long-press, and activates on leftward drag", () => {
    expect(decideBotTimestampTouchMove(-4, 12, false)).toBe("fail");
    expect(decideBotTimestampTouchMove(-6, -7, false)).toBe("fail");
    expect(decideBotTimestampTouchMove(11, 0, false)).toBe("fail");
    expect(decideBotTimestampTouchMove(-20, 0, true)).toBe("fail");
    expect(decideBotTimestampTouchMove(-8, 2, false)).toBe("wait");
    expect(decideBotTimestampTouchMove(-16, 3, false)).toBe("activate");
  });
});

describe("computeBotTimestampDragOffset and opacity", () => {
  it("tracks 1:1 up to the reveal width, applies bounded rubber-band damping past it, and clamps rightward motion", () => {
    expect(computeBotTimestampDragOffset(24)).toBe(0);
    expect(computeBotTimestampDragOffset(0)).toBe(0);
    expect(computeBotTimestampDragOffset(-40)).toBe(-40);
    expect(computeBotTimestampDragOffset(-BOT_TIMESTAMP_REVEAL_WIDTH)).toBe(
      -BOT_TIMESTAMP_REVEAL_WIDTH,
    );

    const overdrag = computeBotTimestampDragOffset(-180);
    expect(overdrag).toBeLessThan(-BOT_TIMESTAMP_REVEAL_WIDTH);
    expect(overdrag).toBeGreaterThan(-(BOT_TIMESTAMP_REVEAL_WIDTH + BOT_TIMESTAMP_MAX_OVERDRAG));

    expect(computeBotTimestampOpacity(0)).toBe(0);
    expect(computeBotTimestampOpacity(-8)).toBe(0);
    expect(computeBotTimestampOpacity(-26)).toBe(0.5);
    expect(computeBotTimestampOpacity(-44)).toBe(1);
    expect(computeBotTimestampOpacity(-90)).toBe(1);
  });
});

describe("formatBotSwipeTimestampParts", () => {
  const nowMs = Date.parse("2026-12-21T06:00:00.000Z");

  it("formats today as time only and earlier days with date and time following locale and 12h/24h", () => {
    expect(
      formatBotSwipeTimestampParts("2026-12-21T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "ko-KR",
        is24Hour: true,
      }),
    ).toEqual({ date: null, time: "13:38", label: "13:38" });

    expect(
      formatBotSwipeTimestampParts("2026-12-20T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "en-US",
        is24Hour: false,
      }),
    ).toEqual({ date: "12/20", time: "1:38 PM", label: "12/20 1:38 PM" });

    expect(
      formatBotSwipeTimestampParts("2025-12-20T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "en-US",
        is24Hour: false,
      }),
    ).toEqual({ date: "12/20/2025", time: "1:38 PM", label: "12/20/2025 1:38 PM" });

    expect(formatBotSwipeTimestampParts("invalid")).toBeNull();
    expect(resolveBotDeviceLocale("ko_KR")).toBe("ko-KR");
    expect(resolveBotDeviceLocale("")).toBeUndefined();
  });
});
