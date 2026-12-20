import { describe, expect, it } from "vite-plus/test";

import { formatBotMessageTimestamp, is24HourFromTimestampFormat } from "./botMessageTimestamp";

describe("formatBotMessageTimestamp", () => {
  const nowMs = Date.parse("2026-12-21T06:00:00.000Z"); // 2026-12-21 15:00 in Asia/Seoul

  it("shows only hours and minutes for today and includes the date on other days", () => {
    const today = formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "en-US",
      is24Hour: false,
    });
    expect(today).toEqual({ date: null, time: "1:38 PM", label: "1:38 PM" });

    const yesterday = formatBotMessageTimestamp("2026-12-20T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "en-US",
      is24Hour: false,
    });
    expect(yesterday).toEqual({
      date: "12/20",
      time: "1:38 PM",
      label: "12/20 1:38 PM",
    });

    const lastYear = formatBotMessageTimestamp("2025-12-20T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "en-US",
      is24Hour: false,
    });
    expect(lastYear).toEqual({
      date: "12/20/2025",
      time: "1:38 PM",
      label: "12/20/2025 1:38 PM",
    });
  });

  it("follows locale and 12-hour vs 24-hour clock preferences including BCP-47 hour cycle tags", () => {
    const ko12 = formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "ko-KR",
      is24Hour: false,
    });
    expect(ko12?.date).toBeNull();
    expect(ko12?.time).toContain("1:38");

    const ko24 = formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "ko-KR",
      is24Hour: true,
    });
    expect(ko24).toEqual({ date: null, time: "13:38", label: "13:38" });

    // macOS Electron encodes AppleICUForce24HourTime as -u-hc-h23 on the system locale tag.
    const macForced24 = formatBotMessageTimestamp("2026-12-21T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "ko-KR-u-hc-h23",
    });
    expect(macForced24).toEqual({ date: null, time: "13:38", label: "13:38" });

    const koYesterday = formatBotMessageTimestamp("2026-12-20T04:38:00.000Z", {
      nowMs,
      timeZone: "Asia/Seoul",
      locale: "ko-KR",
      is24Hour: true,
    });
    expect(koYesterday?.date).not.toBeNull();
    expect(koYesterday?.time).toBe("13:38");
    expect(koYesterday?.label).toBe(`${koYesterday?.date} 13:38`);
  });

  it("returns null for empty or invalid timestamps and maps TimestampFormat cleanly", () => {
    expect(formatBotMessageTimestamp("")).toBeNull();
    expect(formatBotMessageTimestamp("not-a-date")).toBeNull();
    expect(is24HourFromTimestampFormat("locale")).toBeUndefined();
    expect(is24HourFromTimestampFormat("24-hour")).toBe(true);
    expect(is24HourFromTimestampFormat("12-hour")).toBe(false);
  });
});
