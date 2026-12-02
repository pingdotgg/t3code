// @effect-diagnostics globalDate:off - Intl.DateTimeFormat and UTC calendar math require Date objects; the parser never reads the current time.
/**
 * Natural-language quick-add parser for scheduled tasks (English + Romanian).
 * Pure and deterministic: the reference instant and time zones are passed in explicitly,
 * and the parser never reads the wall clock, never makes a request, and never guesses at
 * unsupported rhythms (it rejects them explicitly instead of approximating).
 */
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface QuickAddParseOptions {
  /** Reference instant in epoch ms (pass explicitly — never call Date.now() inside parser). */
  readonly nowMs: number;
  /** Browser/device IANA time zone, e.g. "Europe/Bucharest". */
  readonly clientTimeZone: string;
  /** Server IANA time zone (from scheduledTasksLive.data.timeZone), if known. */
  readonly serverTimeZone?: string | undefined;
  /** Whether the server supports one-time ("once") schedules (default true). */
  readonly allowOnce?: boolean | undefined;
  readonly resolve?: MFunctionType | undefined;
}

export type QuickAddSchedule =
  | {
      readonly type: "fixed_time";
      readonly timeOfDay: string;
      readonly weekdays: ReadonlyArray<number>;
    }
  | { readonly type: "interval"; readonly everyMs: number }
  | {
      readonly type: "once";
      /** ISO 8601 date-time with explicit offset, e.g. "2026-12-03T09:00:00+02:00". */
      readonly runAtIso: string;
      /** Wall-clock datetime-local value in clientTimeZone, e.g. "2026-12-03T09:00". */
      readonly runAtLocal: string;
    };

export type QuickAddParseErrorCode =
  | "empty"
  | "unsupported_rhythm"
  | "unsupported_once"
  | "interval_too_short"
  | "invalid_date_or_time"
  | "dst_nonexistent_time"
  | "in_the_past"
  | "per_task_timezone_unsupported"
  | "unrecognized";

export type QuickAddParseResult =
  | {
      readonly ok: true;
      readonly schedule: QuickAddSchedule;
      readonly matchedPhrase: string;
      readonly suggestedTitle: string | null;
      readonly effectiveTimeZone: string | null;
      readonly timeZoneDiffers: boolean;
      readonly notes: ReadonlyArray<string>;
      readonly summary: string;
    }
  | {
      readonly ok: false;
      readonly code: QuickAddParseErrorCode;
      readonly message: string;
    };

/**
 * Length-preserving fold of Romanian diacritics so ASCII word boundaries (\b) work
 * for both the diacritic and ASCII forms, and match indices still align with the
 * original input for title extraction.
 */
function foldRoDiacritics(text: string): string {
  return text
    .replace(/[ăâ]/g, "a")
    .replace(/î/g, "i")
    .replace(/[șş]/g, "s")
    .replace(/[țţ]/g, "t");
}

/* Weekday tables (JS numbering: 0 = Sunday ... 6 = Saturday)          */

const EN_WEEKDAYS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:sun|sunday|sundays)\b/, 0],
  [/\b(?:mon|monday|mondays)\b/, 1],
  [/\b(?:tue|tues|tuesday|tuesdays)\b/, 2],
  [/\b(?:wed|wednesday|wednesdays)\b/, 3],
  [/\b(?:thu|thur|thurs|thursday|thursdays)\b/, 4],
  [/\b(?:fri|friday|fridays)\b/, 5],
  [/\b(?:sat|saturday|saturdays)\b/, 6],
];

const RO_WEEKDAYS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:dum|duminica)\b/, 0],
  [/\b(?:lun|luni)\b/, 1],
  [/\b(?:mar|marti)\b/, 2],
  [/\b(?:mie|miercuri)\b/, 3],
  [/\b(?:joi)\b/, 4],
  [/\b(?:vin|vineri)\b/, 5],
  [/\b(?:sam|sambata)\b/, 6],
];

const EN_MONTHS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:jan|january)\b/, 1],
  [/\b(?:feb|february)\b/, 2],
  [/\b(?:mar|march)\b/, 3],
  [/\b(?:apr|april)\b/, 4],
  [/\b(?:may)\b/, 5],
  [/\b(?:jun|june)\b/, 6],
  [/\b(?:jul|july)\b/, 7],
  [/\b(?:aug|august)\b/, 8],
  [/\b(?:sep|sept|september)\b/, 9],
  [/\b(?:oct|october)\b/, 10],
  [/\b(?:nov|november)\b/, 11],
  [/\b(?:dec|december)\b/, 12],
];

const RO_MONTHS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:ian|ianuarie)\b/, 1],
  [/\b(?:feb|februarie)\b/, 2],
  [/\b(?:mar|martie)\b/, 3],
  [/\b(?:apr|aprilie)\b/, 4],
  [/\b(?:mai)\b/, 5],
  [/\b(?:iun|iunie)\b/, 6],
  [/\b(?:iul|iulie)\b/, 7],
  [/\b(?:aug|august)\b/, 8],
  [/\b(?:sep|septembrie)\b/, 9],
  [/\b(?:oct|octombrie)\b/, 10],
  [/\b(?:noi|nov|noiembrie|november)\b/, 11],
  [/\b(?:dec|decembrie)\b/, 12],
];

const DAY_LABELS: ReadonlyArray<string> = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function tzParts(epochMs: number, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const bag: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour) % 24,
    minute: Number(bag.minute),
  };
}

function wallClockAsUtcMs(clock: WallClock): number {
  return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, 0, 0);
}

/**
 * Resolve a wall clock in `timeZone` to exact epoch ms. Returns null when the wall clock
 * does not exist in that time zone (DST spring-forward gap).
 */
function resolveWallClock(clock: WallClock, timeZone: string): number | null {
  let guess = wallClockAsUtcMs(clock);
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const rendered = tzParts(guess, timeZone);
    const drift = wallClockAsUtcMs(clock) - wallClockAsUtcMs(rendered);
    if (drift === 0) break;
    guess += drift;
  }
  const rendered = tzParts(guess, timeZone);
  if (
    rendered.year === clock.year &&
    rendered.month === clock.month &&
    rendered.day === clock.day &&
    rendered.hour === clock.hour &&
    rendered.minute === clock.minute
  ) {
    return guess;
  }
  return null;
}

function formatIsoWithOffset(epochMs: number, timeZone: string): string {
  const rendered = tzParts(epochMs, timeZone);
  const offsetMs = wallClockAsUtcMs(rendered) - epochMs;
  const totalMinutes = Math.round(offsetMs / 60_000);
  const sign = totalMinutes < 0 ? "-" : "+";
  const abs = Math.abs(totalMinutes);
  const base = `${rendered.year}-${pad2(rendered.month)}-${pad2(rendered.day)}T${pad2(rendered.hour)}:${pad2(rendered.minute)}:00`;
  if (totalMinutes === 0) return `${base}Z`;
  return `${base}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatLocalInput(epochMs: number, timeZone: string): string {
  const rendered = tzParts(epochMs, timeZone);
  return `${rendered.year}-${pad2(rendered.month)}-${pad2(rendered.day)}T${pad2(rendered.hour)}:${pad2(rendered.minute)}`;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

interface ParsedTime {
  readonly timeOfDay: string;
  readonly ambiguousBareHour: string | null;
}

function parseTimeOfDay(text: string): ParsedTime | null {
  const trimmed = text.trim();
  // H(:MM)?(am|pm) — check before HH:MM so "9:30pm" keeps its meridiem.
  let match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(trimmed);
  if (match) {
    let hour = Number(match[1]!);
    const minute = match[2]! === undefined ? 0 : Number(match[2]!);
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const meridiem = match[3]!;
    if (meridiem === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
    return {
      timeOfDay: `${pad2(hour)}:${pad2(minute)}`,
      ambiguousBareHour: null,
    };
  }
  // HH:MM 24h
  match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (match) {
    const hour = Number(match[1]!);
    const minute = Number(match[2]!);
    if (hour > 23 || minute > 59) return null;
    return { timeOfDay: `${pad2(hour)}:${pad2(minute)}`, ambiguousBareHour: null };
  }
  // Bare hour 0..23
  match = /^(\d{1,2})$/.exec(trimmed);
  if (match) {
    const hour = Number(match[1]!);
    if (hour > 23) return null;
    return {
      timeOfDay: `${pad2(hour)}:00`,
      ambiguousBareHour: hour >= 1 && hour <= 11 ? match[0] : null,
    };
  }
  return null;
}

function looksLikeInvalidTime(text: string): boolean {
  // Something time-shaped that failed validation, e.g. "25:00", "12:60", "13pm", "99".
  return /^\d{1,3}(:\d{2})?(\s*(am|pm))?$/.test(text.trim());
}

function collectWeekdays(text: string): ReadonlyArray<number> {
  const days = new Set<number>();
  for (const [pattern, day] of EN_WEEKDAYS) {
    if (pattern.test(text)) days.add(day);
  }
  for (const [pattern, day] of RO_WEEKDAYS) {
    if (pattern.test(text)) days.add(day);
  }
  return [...days].sort((a, b) => a - b);
}

function err(code: QuickAddParseErrorCode, message: string): QuickAddParseResult {
  return { ok: false, code, message };
}

function extractTitle(input: string, matchedPhrase: string): string | null {
  const idx = foldRoDiacritics(input.toLowerCase()).indexOf(
    foldRoDiacritics(matchedPhrase.toLowerCase()),
  );
  let remainder: string;
  if (idx === -1) {
    remainder = input;
  } else {
    remainder = (input.slice(0, idx) + " " + input.slice(idx + matchedPhrase.length)).trim();
  }
  remainder = remainder.replace(/^[\s:;,—–-]+|[\s:;,—–-]+$/g, "").trim();
  return remainder.length > 0 ? remainder : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NAMED_TIMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:noon|la amiaza|la pranz)\b/, "12:00"],
  [/\b(?:midnight|la miezul noptii)\b/, "00:00"],
];

function formatMinutes(minutes: number): string {
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1);
}

export function parseScheduledTaskQuickAdd(
  input: string,
  options: QuickAddParseOptions,
): QuickAddParseResult {
  const resolve = options.resolve ?? mFallback;
  const allowOnce = options.allowOnce ?? true;
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return err("empty", resolve(msg('Type a schedule, for example "every Monday at 9".')));
  }
  const text = foldRoDiacritics(trimmed.toLowerCase());

  if (/^[\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+\s*$/.test(trimmed)) {
    return err(
      "unsupported_rhythm",
      resolve(msg('Cron expressions are not supported here; use words like "every Monday at 9".')),
    );
  }
  const unsupportedRhythms: ReadonlyArray<RegExp> = [
    /\bevery\s+\d+\s+weeks?\b/,
    /\bevery other (week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/,
    /\bbiweekly\b/,
    /\bfortnightly\b/,
    /\bla\s+\d+\s+saptamani\b/,
    /\bla doua saptamani\b/,
    /\bdin\s+\d+\s+in\s+\d+\s+saptamani\b/,
    /\bo data la doua saptamani\b/,
    /\bevery month\b/,
    /\bmonthly\b/,
    /\bquarterly\b/,
    /\byearly\b/,
    /\bannually\b/,
    /\bevery year\b/,
    /\bin fiecare luna\b/,
    /\blunar\b/,
    /\btrimestrial\b/,
    /\banual\b/,
    /\bin fiecare an\b/,
    /\b\d+(st|nd|rd|th) of every month\b/,
    /\blast business day\b/,
    /\bultima zi lucratoare\b/,
    /\bfirst monday of the month\b/,
    /\bprima luni din lun[aă]\b/,
    /\bexcept\b/,
    /\bcu exceptia\b/,
    /\bbetween\s+\S+\s+and\s+\S+/,
    /\bintre\s+\S+\s+si\s+\S+/,
    /\bduring business hours\b/,
  ];
  for (const pattern of unsupportedRhythms) {
    if (pattern.test(text)) {
      return err(
        "unsupported_rhythm",
        resolve(
          msg(
            "This rhythm is not supported. Schedules can repeat weekly on specific weekdays, run at a fixed interval, or run once.",
          ),
        ),
      );
    }
  }

  const intervalMatch = matchInterval(text);
  if (intervalMatch !== null) {
    if (intervalMatch.everyMs < 60_000) {
      return err("interval_too_short", resolve(msg("Minimum interval is 1 minute.")));
    }
    const minutes = intervalMatch.everyMs / 60_000;
    return {
      ok: true,
      schedule: { type: "interval", everyMs: intervalMatch.everyMs },
      matchedPhrase: intervalMatch.matched,
      suggestedTitle: extractTitle(trimmed, intervalMatch.matched),
      effectiveTimeZone: null,
      timeZoneDiffers: false,
      notes: [],
      summary: resolve(msg("Every {minutes} minutes", { minutes: formatMinutes(minutes) })),
    };
  }

  const onceResult = tryParseOnce(text, trimmed, options, allowOnce, resolve);
  if (onceResult !== null) {
    return onceResult;
  }

  const fixedResult = tryParseFixedTime(text, trimmed, options, resolve);
  if (fixedResult !== null) {
    return fixedResult;
  }

  if (/\b(utc|gmt|est|edt|cst|cdt|mst|mdt|pst|pdt|eet|cet|bst|ist)\b/.test(text)) {
    return err(
      "per_task_timezone_unsupported",
      resolve(
        msg(
          "Fixed-time tasks always use the server's time zone; a per-task time zone is not supported.",
        ),
      ),
    );
  }

  return err(
    "unrecognized",
    resolve(
      msg(
        'Could not understand that schedule. Try "every Monday at 9", "every 15 minutes", or "tomorrow at 9".',
      ),
    ),
  );
}

interface IntervalMatch {
  readonly everyMs: number;
  readonly matched: string;
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  secundă: 1000,
  secunda: 1000,
  secunde: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  minut: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  oră: 3_600_000,
  ora: 3_600_000,
  ore: 3_600_000,
};

function unitMs(unit: string): number | null {
  const key = unit.normalize("NFC");
  return Object.prototype.hasOwnProperty.call(UNIT_MS, key) ? (UNIT_MS[key] ?? null) : null;
}

const INTERVAL_UNITS =
  "min|mins|minutes|minute|minut|m|hrs|hr|hours|hour|h|secs|sec|seconds|second|s|secunde|secunda|ore|ora";

function matchInterval(text: string): IntervalMatch | null {
  const hourly = /\bhourly\b/.exec(text);
  if (hourly) return { everyMs: 3_600_000, matched: hourly[0] };

  // din ora in ora / din oră în oră
  const dinOra = /\bdin ora in ora\b/.exec(text);
  if (dinOra) return { everyMs: 3_600_000, matched: dinOra[0] };

  // every minute / every hour / la fiecare minut / la fiecare oră(ora)
  const singular = /(?:la fiecare|every)\s+(minut|ora|minute|hour)\b/.exec(text);
  if (singular) {
    const ms = /^(minut|minute)$/.test(singular[1]!) ? 60_000 : 3_600_000;
    return { everyMs: ms, matched: singular[0] };
  }

  // din <N> in <N> (de )?(minute|ore|secunde)
  const dinRe = new RegExp(
    `\\bdin\\s+(\\d+(?:[.,]\\d+)?)\\s+[iî]n\\s+\\d+(?:[.,]\\d+)?\\s+(?:de\\s+)?(${INTERVAL_UNITS})\\b`,
  ).exec(text);
  if (dinRe) {
    const n = parseFloat(dinRe[1]!.replace(",", "."));
    const ms = unitMs(dinRe[2]!);
    if (ms !== null) return { everyMs: n * ms, matched: dinRe[0] };
  }

  // every <N><unit> / la fiecare <N> <unit>
  const everyRe = new RegExp(
    `(?:every|la fiecare)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${INTERVAL_UNITS})\\b`,
  ).exec(text.normalize("NFC"));
  if (everyRe) {
    const n = parseFloat(everyRe[1]!.replace(",", "."));
    const ms = unitMs(everyRe[2]!);
    if (ms !== null) return { everyMs: n * ms, matched: everyRe[0] };
  }

  return null;
}

function tryParseFixedTime(
  text: string,
  original: string,
  options: QuickAddParseOptions,
  resolve: MFunctionType,
): QuickAddParseResult | null {
  let weekdays: ReadonlyArray<number> | null = null;
  let dayPhrase: string | null = null;

  const dailyPatterns: ReadonlyArray<RegExp> = [
    /\bevery day\b/,
    /\bdaily\b/,
    /\bin fiecare zi\b/,
    /\bzilnic\b/,
  ];
  const weekdaySetPatterns: ReadonlyArray<RegExp> = [
    /\bevery weekday\b/,
    /\bweekdays\b/,
    /\bin zilele lucratoare\b/,
    /\bzile lucratoare\b/,
  ];
  const weekendPatterns: ReadonlyArray<RegExp> = [
    /\bevery weekend\b/,
    /\bweekends\b/,
    /\bin weekend\b/,
    /\bweekend\b/,
  ];

  for (const [patterns, days] of [
    [dailyPatterns, [0, 1, 2, 3, 4, 5, 6]],
    [weekdaySetPatterns, [1, 2, 3, 4, 5]],
    [weekendPatterns, [0, 6]],
  ] as const) {
    if (weekdays !== null) break;
    for (const pattern of patterns) {
      const m = pattern.exec(text);
      if (m) {
        weekdays = [...days];
        dayPhrase = m[0];
        break;
      }
    }
  }
  if (weekdays === null) {
    const days = collectWeekdays(text);
    if (days.length > 0) {
      weekdays = days;
      dayPhrase = null;
    }
  }
  if (weekdays === null) return null;

  // Determine the time: named times, then "at/la <time>", then a bare HH:MM token.
  let timeOfDay: string | null = null;
  let timePhrase: string | null = null;
  let ambiguousBareHour: string | null = null;

  for (const [pattern, tod] of NAMED_TIMES) {
    const m = pattern.exec(text);
    if (m) {
      timeOfDay = tod;
      timePhrase = m[0];
      break;
    }
  }
  if (timeOfDay === null) {
    const atLa = /(?:\bat\b|\bla\b)\s+([^\s,]+(?:\s*(?:am|pm))?)/.exec(text);
    if (atLa) {
      const candidate = atLa[1]!.trim();
      const parsed = parseTimeOfDay(candidate);
      if (parsed) {
        timeOfDay = parsed.timeOfDay;
        timePhrase = atLa[0];
        ambiguousBareHour = parsed.ambiguousBareHour;
      } else if (looksLikeInvalidTime(candidate)) {
        return err(
          "invalid_date_or_time",
          resolve(msg("That time of day is not valid: {time}", { time: candidate })),
        );
      }
    }
  }
  if (timeOfDay === null) {
    const bareTime = /\b(\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm))\b/.exec(text);
    if (bareTime) {
      const parsed = parseTimeOfDay(bareTime[1]!.trim());
      if (parsed) {
        timeOfDay = parsed.timeOfDay;
        timePhrase = bareTime[1]!;
      }
    }
  }
  if (timeOfDay === null) return null;

  // Per-task timezone rejection: a TZ abbreviation directly after the time.
  if (timePhrase !== null) {
    const tzAfter = new RegExp(
      `${escapeRegExp(timePhrase)}\\s+(utc|gmt|est|edt|cst|cdt|mst|mdt|pst|pdt|eet|cet|bst|ist)\\b`,
    ).exec(text);
    const bareTz =
      /\b(?:at|la)\s+\d{1,2}\s+(utc|gmt|est|edt|cst|cdt|mst|mdt|pst|pdt|eet|cet|bst|ist)\b/.exec(
        text,
      );
    if (tzAfter || bareTz) {
      return err(
        "per_task_timezone_unsupported",
        resolve(
          msg(
            "Fixed-time tasks always use the server's time zone; a per-task time zone is not supported.",
          ),
        ),
      );
    }
  }

  const matchedPhrase = buildMatchedPhrase(original, text, timePhrase, dayPhrase);

  const effectiveTimeZone = options.serverTimeZone ?? options.clientTimeZone;
  const timeZoneDiffers =
    options.serverTimeZone !== undefined && options.serverTimeZone !== options.clientTimeZone;

  const notes: Array<string> = [];
  if (ambiguousBareHour !== null) {
    notes.push(
      resolve(msg("Interpreted {raw} as {timeOfDay}", { raw: ambiguousBareHour, timeOfDay })),
    );
  }
  notes.push(resolve(msg("Runs in time zone {timeZone}", { timeZone: effectiveTimeZone })));
  if (timeZoneDiffers) {
    notes.push(
      resolve(
        msg(
          "This task runs in the server time zone ({serverTimeZone}), not your local time zone ({clientTimeZone}).",
          {
            serverTimeZone: options.serverTimeZone ?? "",
            clientTimeZone: options.clientTimeZone,
          },
        ),
      ),
    );
  }

  const dayNames = weekdays.map((day) => DAY_LABELS[day]);
  const summary = resolve(
    msg("Every {days} at {time}", { days: dayNames.join(", "), time: timeOfDay }),
  );

  return {
    ok: true,
    schedule: { type: "fixed_time", timeOfDay, weekdays },
    matchedPhrase,
    suggestedTitle: extractTitle(original, matchedPhrase),
    effectiveTimeZone,
    timeZoneDiffers,
    notes,
    summary,
  };
}

function buildMatchedPhrase(
  original: string,
  text: string,
  timePhrase: string | null,
  dayPhrase: string | null,
): string {
  const anchors: Array<number> = [];
  const keywordPatterns: ReadonlyArray<RegExp> = [
    /\bevery\b/,
    /\bdaily\b/,
    /\bweekdays?\b/,
    /\bweekends?\b/,
    /\bin fiecare\b/,
    /\bzilnic\b/,
    /\bin zilele\b/,
    /\bzile lucratoare\b/,
    /\bin weekend\b/,
  ];
  for (const pattern of keywordPatterns) {
    const m = pattern.exec(text);
    if (m) anchors.push(m.index);
  }
  if (dayPhrase !== null) {
    const idx = text.indexOf(dayPhrase);
    if (idx !== -1) anchors.push(idx);
  }
  for (const table of [EN_WEEKDAYS, RO_WEEKDAYS]) {
    for (const [pattern] of table) {
      const m = pattern.exec(text);
      if (m) anchors.push(m.index);
    }
  }
  let start = anchors.length > 0 ? Math.min(...anchors) : 0;
  // Include a leading "every"/"în fiecare" when it directly precedes the first anchor.
  const before = text.slice(0, start);
  const leadMatch = /(?:every|la fiecare|in fiecare)\s*$/.exec(before);
  if (leadMatch) {
    start -= leadMatch[0].length;
  }
  let end = original.length;
  if (timePhrase !== null) {
    const timeIdx = text.indexOf(timePhrase.toLowerCase());
    if (timeIdx !== -1) {
      end = Math.min(original.length, timeIdx + timePhrase.length);
    }
  }
  if (end <= start) {
    return original.trim();
  }
  return original.slice(start, end).trim();
}

function tryParseOnce(
  text: string,
  original: string,
  options: QuickAddParseOptions,
  allowOnce: boolean,
  resolve: MFunctionType,
): QuickAddParseResult | null {
  const tz = options.clientTimeZone;

  const unsupportedOnce = (): QuickAddParseResult =>
    err("unsupported_once", resolve(msg("One-time schedules are not supported by this server.")));

  // Relative offset: in <N> (minutes|hours) / peste <N> (de )?(minute|ore)
  const relMatch =
    /(?:\bin\s+(\d+(?:[.,]\d+)?)\s*(minutes|minute|mins|min|m|hours|hour|hrs|hr|h)\b|\bpeste\s+(\d+(?:[.,]\d+)?)\s+(?:de\s+)?(minute|min|ore|ora)\b)/.exec(
      text,
    );
  if (relMatch) {
    if (!allowOnce) return unsupportedOnce();
    const n = parseFloat((relMatch[1] ?? relMatch[3])!.replace(",", "."));
    const ms = unitMs((relMatch[2] ?? relMatch[4])!);
    if (ms === null) return null;
    if (ms < 60_000) {
      return err("interval_too_short", resolve(msg("Minimum interval is 1 minute.")));
    }
    return finalizeOnce(options.nowMs + n * ms, relMatch[0], original, tz, resolve);
  }

  // Extract a trailing "at/la <time>" or named time.
  const extractTime = (): { readonly timeOfDay: string; readonly full: string } | null => {
    const atLa = /(?:\bat\b|\bla\b)\s+([^\s,]+(?:\s*(?:am|pm))?)\s*$/.exec(text);
    if (atLa) {
      const parsed = parseTimeOfDay(atLa[1]!.trim());
      if (parsed) return { timeOfDay: parsed.timeOfDay, full: atLa[0].trim() };
      return null;
    }
    for (const [pattern, tod] of NAMED_TIMES) {
      const m = pattern.exec(text);
      if (m) return { timeOfDay: tod, full: m[0] };
    }
    return null;
  };

  const nowParts = tzParts(options.nowMs, tz);

  const buildAndFinish = (
    year: number,
    month: number,
    day: number,
    timeOfDay: string,
    matched: string,
  ): QuickAddParseResult => {
    const parts = timeOfDay.split(":").map(Number);
    const hour = parts[0]!;
    const minute = parts[1]!;
    return finishCandidate(
      { year, month, day, hour, minute },
      matched,
      original,
      options,
      resolve,
      tz,
    );
  };

  // today / azi / astăzi at <time>
  const todayMatch = /\b(today|azi|astazi)\b/.exec(text);
  if (todayMatch) {
    if (!allowOnce) return unsupportedOnce();
    const time = extractTime();
    if (time === null) return invalidTime(resolve);
    return buildAndFinish(
      nowParts.year,
      nowParts.month,
      nowParts.day,
      time.timeOfDay,
      `${todayMatch[0]} ${time.full}`,
    );
  }

  // poimâine / day after tomorrow — must run before the mâine check.
  const dayAfterMatch = /\b(poimaine|day after tomorrow)\b/.exec(text);
  if (dayAfterMatch) {
    if (!allowOnce) return unsupportedOnce();
    const time = extractTime();
    if (time === null) return invalidTime(resolve);
    const base = addDays(nowParts, 2);
    return buildAndFinish(
      base.year,
      base.month,
      base.day,
      time.timeOfDay,
      `${dayAfterMatch[0]} ${time.full}`,
    );
  }

  // tomorrow / mâine at <time>
  const tomorrowMatch = /\b(tomorrow|maine)\b/.exec(text);
  if (tomorrowMatch) {
    if (!allowOnce) return unsupportedOnce();
    const time = extractTime();
    if (time === null) return invalidTime(resolve);
    const base = addDays(nowParts, 1);
    return buildAndFinish(
      base.year,
      base.month,
      base.day,
      time.timeOfDay,
      `${tomorrowMatch[0]} ${time.full}`,
    );
  }

  // next <weekday> / <weekday> viitoare / săptămâna viitoare <weekday>
  const nextEn =
    /\bnext\s+(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)\b/.exec(
      text,
    );
  const nextRo =
    /\b(duminica|luni|marti|miercuri|joi|vineri|sambata)\s+viitoare\b/.exec(text) ??
    /\bsaptamana viitoare\s+(duminica|luni|marti|miercuri|joi|vineri|sambata)\b/.exec(text);
  if (nextEn || nextRo) {
    if (!allowOnce) return unsupportedOnce();
    const time = extractTime();
    if (time === null) return invalidTime(resolve);
    const word = (nextEn ? nextEn[1]! : nextRo?.[1]) ?? "";
    let targetDay: number | null = null;
    const table = nextEn ? EN_WEEKDAYS : RO_WEEKDAYS;
    for (const [pattern, day] of table) {
      if (pattern.test(` ${word} `)) {
        targetDay = day;
        break;
      }
    }
    if (targetDay === null) return null;
    const base = nextWeekday(nowParts, targetDay);
    const matchedText = nextEn?.[0] ?? nextRo?.[0] ?? "";
    return buildAndFinish(
      base.year,
      base.month,
      base.day,
      time.timeOfDay,
      `${matchedText} ${time.full}`,
    );
  }

  // Explicit ISO date: (on |pe )?YYYY-MM-DD (at|la) <time>
  const isoMatch =
    /\b(?:on\s+|pe\s+)?(\d{4})-(\d{2})-(\d{2})\s+(?:at|la)\s+([^\s,]+(?:\s*(?:am|pm))?)/.exec(text);
  if (isoMatch) {
    if (!allowOnce) return unsupportedOnce();
    const year = Number(isoMatch[1]!);
    const month = Number(isoMatch[2]!);
    const day = Number(isoMatch[3]!);
    if (!isRealCalendarDate(year, month, day)) {
      return err("invalid_date_or_time", resolve(msg("That calendar date does not exist.")));
    }
    const parsed = parseTimeOfDay(isoMatch[4]!.trim());
    if (!parsed) return invalidTime(resolve);
    return buildAndFinish(year, month, day, parsed.timeOfDay, isoMatch[0]);
  }

  // EN: <Month> <D>[,] [YYYY] at <time>
  const enDateMatch =
    /\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?\s+at\s+([^\s,]+(?:\s*(?:am|pm))?)/.exec(
      text,
    );
  if (enDateMatch) {
    if (!allowOnce) return unsupportedOnce();
    let month = 0;
    for (const [pattern, monthNumber] of EN_MONTHS) {
      if (pattern.test(enDateMatch[1]!)) {
        month = monthNumber;
        break;
      }
    }
    const day = Number(enDateMatch[2]!);
    const year = enDateMatch[3]! !== undefined ? Number(enDateMatch[3]!) : nowParts.year;
    if (!isRealCalendarDate(year, month, day)) {
      return err("invalid_date_or_time", resolve(msg("That calendar date does not exist.")));
    }
    const parsed = parseTimeOfDay(enDateMatch[4]!.trim());
    if (!parsed) return invalidTime(resolve);
    return buildAndFinish(year, month, day, parsed.timeOfDay, enDateMatch[0]);
  }

  // RO: pe <D> <Lună> [YYYY] la <time>
  const roDateMatch =
    /\bpe\s+(\d{1,2})\s+(ianuarie|ian|februarie|feb|martie|mar|aprilie|apr|mai|iunie|iun|iulie|iul|august|aug|septembrie|sep|octombrie|oct|noiembrie|noi|november|decembrie|dec)(?:\s+(\d{4}))?\s+la\s+([^\s,]+(?:\s*(?:am|pm))?)/.exec(
      text,
    );
  if (roDateMatch) {
    if (!allowOnce) return unsupportedOnce();
    let month = 0;
    for (const [pattern, monthNumber] of RO_MONTHS) {
      if (pattern.test(roDateMatch[2]!)) {
        month = monthNumber;
        break;
      }
    }
    const day = Number(roDateMatch[1]!);
    const year = roDateMatch[3]! !== undefined ? Number(roDateMatch[3]!) : nowParts.year;
    if (!isRealCalendarDate(year, month, day)) {
      return err("invalid_date_or_time", resolve(msg("That calendar date does not exist.")));
    }
    const parsed = parseTimeOfDay(roDateMatch[4]!.trim());
    if (!parsed) return invalidTime(resolve);
    return buildAndFinish(year, month, day, parsed.timeOfDay, roDateMatch[0]);
  }

  return null;
}

function invalidTime(resolve: MFunctionType): QuickAddParseResult {
  return err("invalid_date_or_time", resolve(msg("That time of day is not valid.")));
}

function addDays(parts: WallClock, days: number): WallClock {
  const probe = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: probe.getUTCFullYear(),
    month: probe.getUTCMonth() + 1,
    day: probe.getUTCDate(),
    hour: parts.hour,
    minute: parts.minute,
  };
}

function nextWeekday(parts: WallClock, targetDay: number): WallClock {
  const probe = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const current = probe.getUTCDay();
  let delta = (targetDay - current + 7) % 7;
  if (delta === 0) delta = 7;
  return addDays(parts, delta);
}

function finishCandidate(
  clock: WallClock,
  matched: string,
  original: string,
  options: QuickAddParseOptions,
  resolve: MFunctionType,
  timeZone: string,
): QuickAddParseResult {
  if (!isRealCalendarDate(clock.year, clock.month, clock.day)) {
    return err("invalid_date_or_time", resolve(msg("That calendar date does not exist.")));
  }
  const epochMs = resolveWallClock(clock, timeZone);
  if (epochMs === null) {
    return err(
      "dst_nonexistent_time",
      resolve(
        msg("That local time does not exist in {timeZone} because of a daylight-saving jump.", {
          timeZone,
        }),
      ),
    );
  }
  if (epochMs <= options.nowMs) {
    return err("in_the_past", resolve(msg("That time is in the past.")));
  }
  return finalizeOnce(epochMs, matched, original, timeZone, resolve);
}

function finalizeOnce(
  epochMs: number,
  matched: string,
  original: string,
  timeZone: string,
  resolve: MFunctionType,
): QuickAddParseResult {
  const runAtIso = formatIsoWithOffset(epochMs, timeZone);
  const runAtLocal = formatLocalInput(epochMs, timeZone);
  return {
    ok: true,
    schedule: { type: "once", runAtIso, runAtLocal },
    matchedPhrase: matched,
    suggestedTitle: extractTitle(original, matched),
    effectiveTimeZone: timeZone,
    timeZoneDiffers: false,
    notes: [resolve(msg("Runs once in your local time zone ({timeZone})", { timeZone }))],
    summary: resolve(msg("Once at {time}", { time: runAtLocal })),
  };
}
