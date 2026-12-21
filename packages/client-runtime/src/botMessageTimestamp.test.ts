import { describe, expect, it } from "vite-plus/test";

import {
  formatBotMessageTimestamp,
  is24HourFromTimestampFormat,
  resolveBotLocale,
} from "./botMessageTimestamp.ts";

describe("formatBotMessageTimestamp", () => {
  const nowMs = Date.parse("2026-12-21T06:00:00.000Z");

  it("shows only time for today, month/day + time for earlier days this year, and full date for other years", () => {
    expect(
      formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "en-US",
        is24Hour: false,
      }),
    ).toEqual({ date: null, time: "1:38 PM", label: "1:38 PM" });

    expect(
      formatBotMessageTimestamp("2026-12-20T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "en-US",
        is24Hour: false,
      }),
    ).toEqual({ date: "12/20", time: "1:38 PM", label: "12/20 1:38 PM" });

    expect(
      formatBotMessageTimestamp("2025-12-20T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "en-US",
        is24Hour: false,
      }),
    ).toEqual({ date: "12/20/2025", time: "1:38 PM", label: "12/20/2025 1:38 PM" });
  });

  it("honors 12h/24h overrides, BCP-47 hour cycle tags, and invalid inputs", () => {
    expect(
      formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "ko-KR",
        is24Hour: true,
      }),
    ).toEqual({ date: null, time: "13:38", label: "13:38" });

    expect(
      formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
        nowMs,
        timeZone: "Asia/Seoul",
        locale: "ko-KR-u-hc-h23",
      }),
    ).toEqual({ date: null, time: "13:38", label: "13:38" });

    expect(formatBotMessageTimestamp("")).toBeNull();
    expect(formatBotMessageTimestamp("not-a-date")).toBeNull();
    expect(resolveBotLocale("ko_KR")).toBe("ko-KR");
    expect(resolveBotLocale("  en_US  ")).toBe("en-US");
    expect(resolveBotLocale("")).toBeUndefined();
    expect(resolveBotLocale("not_a_real_locale_123456789")).toBeUndefined();
    expect(is24HourFromTimestampFormat("locale")).toBeUndefined();
    expect(is24HourFromTimestampFormat("24-hour")).toBe(true);
    expect(is24HourFromTimestampFormat("12-hour")).toBe(false);
  });
});
