import { describe, expect, it } from "vite-plus/test";

import { parseScheduledTaskQuickAdd, type QuickAddParseOptions } from "./scheduledTaskQuickAdd.ts";

// 2026-06-15 is a Monday. In Europe/Bucharest (UTC+3 in June) this is 13:00 local.
const NOW_MS = Date.parse("2026-06-15T10:00:00.000Z");

function options(overrides: Partial<QuickAddParseOptions> = {}): QuickAddParseOptions {
  return {
    nowMs: NOW_MS,
    clientTimeZone: "Europe/Bucharest",
    ...overrides,
  };
}

function parse(input: string, overrides: Partial<QuickAddParseOptions> = {}) {
  return parseScheduledTaskQuickAdd(input, options(overrides));
}

describe("parseScheduledTaskQuickAdd fixed_time English", () => {
  it("parses every Monday at 9 with Monday = 1 (JS weekday numbering)", () => {
    const result = parse("every Monday at 9");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schedule).toEqual({ type: "fixed_time", timeOfDay: "09:00", weekdays: [1] });
    expect(result.suggestedTitle).toBeNull();
    expect(result.notes.some((note) => note.includes("09:00"))).toBe(true);
  });

  it("parses daily / weekdays / weekends", () => {
    const daily = parse("daily at 9:30");
    expect(daily.ok && daily.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "09:30",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    const weekdays = parse("weekdays at 8am");
    expect(weekdays.ok && weekdays.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "08:00",
      weekdays: [1, 2, 3, 4, 5],
    });
    const weekends = parse("weekends at 10:15");
    expect(weekends.ok && weekends.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "10:15",
      weekdays: [0, 6],
    });
  });

  it("parses weekday lists", () => {
    const result = parse("every mon, wed, fri at 14:00");
    expect(result.ok && result.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "14:00",
      weekdays: [1, 3, 5],
    });
    const andList = parse("every Monday, Wednesday and Friday at 9");
    expect(andList.ok && andList.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1, 3, 5],
    });
  });

  it("extracts the title before the schedule phrase", () => {
    const result = parse("Triage issues every Friday at 16:00");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestedTitle).toBe("Triage issues");
    expect(result.schedule).toEqual({ type: "fixed_time", timeOfDay: "16:00", weekdays: [5] });
  });

  it("parses 12h times correctly", () => {
    expect(
      parse("every monday at 12am").ok &&
        (parse("every monday at 12am") as never as { schedule: { timeOfDay: string } }).schedule
          .timeOfDay,
    ).toBe("00:00");
    const pm = parse("every monday at 2:30pm");
    expect(pm.ok && pm.schedule).toEqual({ type: "fixed_time", timeOfDay: "14:30", weekdays: [1] });
    const noon = parse("every monday at noon");
    expect(noon.ok && noon.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "12:00",
      weekdays: [1],
    });
  });

  it("rejects invalid times", () => {
    const result = parse("every monday at 25:00");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("invalid_date_or_time");
  });
});

describe("parseScheduledTaskQuickAdd fixed_time Romanian", () => {
  it("parses în fiecare luni la 9 with Monday = 1", () => {
    const result = parse("în fiecare luni la 9");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schedule).toEqual({ type: "fixed_time", timeOfDay: "09:00", weekdays: [1] });
  });

  it("parses ASCII Romanian without diacritics", () => {
    const result = parse("in fiecare zi la 08:30");
    expect(result.ok && result.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "08:30",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
  });

  it("parses zile lucrătoare and weekday lists", () => {
    const workdays = parse("în zilele lucrătoare la 9");
    expect(workdays.ok && workdays.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3, 4, 5],
    });
    const list = parse("luni și joi la 14:30");
    expect(list.ok && list.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "14:30",
      weekdays: [1, 4],
    });
  });

  it("parses duminică = 0 and sâmbătă = 6", () => {
    const sunday = parse("duminică la 10");
    expect(sunday.ok && sunday.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "10:00",
      weekdays: [0],
    });
    const saturday = parse("sâmbătă la 11");
    expect(saturday.ok && saturday.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "11:00",
      weekdays: [6],
    });
  });

  it("extracts the Romanian title", () => {
    const result = parse("Verifică PR-urile în fiecare marți la 10");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestedTitle).toBe("Verifică PR-urile");
    expect(result.schedule).toEqual({ type: "fixed_time", timeOfDay: "10:00", weekdays: [2] });
  });
});

describe("parseScheduledTaskQuickAdd intervals", () => {
  it("parses English intervals", () => {
    expect(
      parse("every 15 minutes").ok &&
        (parse("every 15 minutes") as never as { schedule: unknown }).schedule,
    ).toEqual({
      type: "interval",
      everyMs: 15 * 60_000,
    });
    const hours = parse("every 2 hours");
    expect(hours.ok && hours.schedule).toEqual({ type: "interval", everyMs: 2 * 3_600_000 });
    const decimal = parse("every 1.5 hours");
    expect(decimal.ok && decimal.schedule).toEqual({ type: "interval", everyMs: 90 * 60_000 });
    const hourly = parse("hourly");
    expect(hourly.ok && hourly.schedule).toEqual({ type: "interval", everyMs: 3_600_000 });
  });

  it("parses Romanian intervals", () => {
    const min = parse("la fiecare 30 minute");
    expect(min.ok && min.schedule).toEqual({ type: "interval", everyMs: 30 * 60_000 });
    const hour = parse("la fiecare oră");
    expect(hour.ok && hour.schedule).toEqual({ type: "interval", everyMs: 3_600_000 });
    const din = parse("din 15 în 15 minute");
    expect(din.ok && din.schedule).toEqual({ type: "interval", everyMs: 15 * 60_000 });
    const decimal = parse("la fiecare 1,5 ore");
    expect(decimal.ok && decimal.schedule).toEqual({ type: "interval", everyMs: 90 * 60_000 });
  });

  it("rejects sub-minute intervals", () => {
    const en = parse("every 30 seconds");
    expect(en.ok).toBe(false);
    if (!en.ok) expect(en.code).toBe("interval_too_short");
    const ro = parse("la fiecare 30 secunde");
    expect(ro.ok).toBe(false);
    if (!ro.ok) expect(ro.code).toBe("interval_too_short");
  });
});

describe("parseScheduledTaskQuickAdd once", () => {
  it("parses tomorrow at 9 in the client time zone", () => {
    const result = parse("tomorrow at 9");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schedule.type).toBe("once");
    if (result.schedule.type !== "once") return;
    // 2026-06-16 09:00 in Europe/Bucharest (UTC+3)
    expect(result.schedule.runAtIso).toBe("2026-06-16T09:00:00+03:00");
    expect(result.schedule.runAtLocal).toBe("2026-06-16T09:00");
  });

  it("parses mâine la 9:30", () => {
    const result = parse("mâine la 9:30");
    expect(result.ok).toBe(true);
    if (!result.ok || result.schedule.type !== "once") return;
    expect(result.schedule.runAtLocal).toBe("2026-06-16T09:30");
  });

  it("parses relative offsets", () => {
    const result = parse("in 2 hours");
    expect(result.ok).toBe(true);
    if (!result.ok || result.schedule.type !== "once") return;
    // nowMs + 2h in Bucharest local: 13:00 + 2h = 15:00
    expect(result.schedule.runAtIso).toBe("2026-06-15T15:00:00+03:00");
    const ro = parse("peste 45 minute");
    expect(ro.ok).toBe(true);
    if (!ro.ok || ro.schedule.type !== "once") return;
    expect(ro.schedule.runAtLocal).toBe("2026-06-15T13:45");
  });

  it("parses explicit ISO dates", () => {
    const result = parse("on 2026-12-15 at 14:00");
    expect(result.ok).toBe(true);
    if (!result.ok || result.schedule.type !== "once") return;
    // December in Bucharest is UTC+2
    expect(result.schedule.runAtIso).toBe("2026-12-15T14:00:00+02:00");
  });

  it("parses Romanian explicit dates", () => {
    const result = parse("pe 15 decembrie la 09:00");
    expect(result.ok).toBe(true);
    if (!result.ok || result.schedule.type !== "once") return;
    expect(result.schedule.runAtLocal).toBe("2026-12-15T09:00");
  });

  it("parses next Monday at 10", () => {
    const result = parse("next Monday at 10");
    expect(result.ok).toBe(true);
    if (!result.ok || result.schedule.type !== "once") return;
    // Reference is Monday 2026-06-15; next Monday is 2026-06-22.
    expect(result.schedule.runAtLocal).toBe("2026-06-22T10:00");
  });

  it("rejects past times without shifting them", () => {
    // nowMs is 13:00 local; 08:00 today is in the past.
    const result = parse("today at 08:00");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("in_the_past");
    const old = parse("on 2020-01-01 at 9:00");
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.code).toBe("in_the_past");
  });

  it("rejects impossible calendar dates", () => {
    const result = parse("on 2026-02-30 at 9:00");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_date_or_time");
  });

  it("rejects DST spring-forward non-existent times", () => {
    // Europe/Bucharest jumps forward on 2026-03-29 at 03:00.
    const ro = parse("on 2026-03-29 at 03:30", { nowMs: Date.parse("2026-03-01T10:00:00.000Z") });
    expect(ro.ok).toBe(false);
    if (!ro.ok) expect(ro.code).toBe("dst_nonexistent_time");
    // America/New_York jumps forward on 2026-03-08 at 02:00.
    const ny = parse("on 2026-03-08 at 02:30", {
      nowMs: Date.parse("2026-03-01T10:00:00.000Z"),
      clientTimeZone: "America/New_York",
    });
    expect(ny.ok).toBe(false);
    if (!ny.ok) expect(ny.code).toBe("dst_nonexistent_time");
  });

  it("rejects once when the server does not support it", () => {
    const result = parse("tomorrow at 9", { allowOnce: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_once");
  });
});

describe("parseScheduledTaskQuickAdd time zones", () => {
  it("notes when the server time zone differs from the client", () => {
    const result = parse("every Monday at 9", {
      clientTimeZone: "Europe/Bucharest",
      serverTimeZone: "America/New_York",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timeZoneDiffers).toBe(true);
    expect(result.effectiveTimeZone).toBe("America/New_York");
    expect(result.notes.some((note) => note.includes("America/New_York"))).toBe(true);
  });

  it("does not flag a difference when time zones match", () => {
    const result = parse("every Monday at 9", {
      clientTimeZone: "Europe/Bucharest",
      serverTimeZone: "Europe/Bucharest",
    });
    expect(result.ok && result.timeZoneDiffers).toBe(false);
  });
});

describe("parseScheduledTaskQuickAdd rejections", () => {
  it.each([
    ["every 2 weeks", "unsupported_rhythm"],
    ["biweekly", "unsupported_rhythm"],
    ["every other Monday", "unsupported_rhythm"],
    ["monthly", "unsupported_rhythm"],
    ["last business day", "unsupported_rhythm"],
    ["în fiecare lună", "unsupported_rhythm"],
    ["la două săptămâni", "unsupported_rhythm"],
    ["ultima zi lucrătoare", "unsupported_rhythm"],
    ["between 9 and 5", "unsupported_rhythm"],
    ["0 9 * * 1", "unsupported_rhythm"],
    ["every Monday at 9 UTC", "per_task_timezone_unsupported"],
  ])('rejects "%s" with %s', (input, code) => {
    const result = parse(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(code);
  });

  it("returns unrecognized for gibberish", () => {
    const result = parse("blorp glorp");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unrecognized");
  });

  it("returns empty for blank input", () => {
    const result = parse("   ");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("empty");
  });
});
