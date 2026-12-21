export type TimeHourCycle = "h11" | "h12" | "h23";

export interface TimeParseOptions {
  readonly hour12: boolean;
  readonly hourCycle?: TimeHourCycle | undefined;
  readonly amTokens?: ReadonlyArray<string> | undefined;
  readonly pmTokens?: ReadonlyArray<string> | undefined;
  readonly preferredPeriod?: "am" | "pm" | undefined;
}

const DEFAULT_AM_TOKENS = ["am", "a"] as const;
const DEFAULT_PM_TOKENS = ["pm", "p"] as const;

function formatHHMM(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function parseHHMM(
  value: string,
): { readonly hours: number; readonly minutes: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes };
}

export function normalizeHHMM(value: string): string {
  const parsed = parseHHMM(value);
  return parsed ? formatHHMM(parsed.hours, parsed.minutes) : "";
}

function buildTimeSlots(stepMinutes = 15): ReadonlyArray<string> {
  const step = Math.max(1, Math.min(60, Math.round(stepMinutes)));
  const slots: string[] = [];
  for (let total = 0; total < 24 * 60; total += step) {
    slots.push(formatHHMM(Math.floor(total / 60), total % 60));
  }
  return slots;
}

export const DEFAULT_TIME_SLOTS: ReadonlyArray<string> = buildTimeSlots(15);

function insertSortedTimeSlot(slots: ReadonlyArray<string>, value: string): ReadonlyArray<string> {
  const normalized = normalizeHHMM(value);
  if (!normalized || slots.includes(normalized)) return slots;
  const next = [...slots];
  const index = next.findIndex((slot) => slot > normalized);
  if (index === -1) {
    next.push(normalized);
  } else {
    next.splice(index, 0, normalized);
  }
  return next;
}

const DECIMAL_DIGIT_RE = /\p{Nd}/u;

// Unicode lays out every decimal digit set (Arabic, Myanmar, full-width, ...) as runs of ten
// starting at zero, so a digit's value is its offset from the start of its run.
function toAsciiDigit(digit: string): string {
  const codePoint = digit.codePointAt(0) ?? 0;
  let start = codePoint;
  while (DECIMAL_DIGIT_RE.test(String.fromCodePoint(start - 1))) start--;
  return String((codePoint - start) % 10);
}

// Also drops invisible format characters such as bidi marks that ride along with pasted text.
function normalizeDigits(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Nd}/gu, (digit) => (digit >= "0" && digit <= "9" ? digit : toAsciiDigit(digit)))
    .replaceAll("：", ":")
    .replaceAll("．", ".");
}

function normalizeToken(text: string): string {
  return normalizeDigits(text)
    .toLowerCase()
    .replace(/[\s.\u00a0\u202f]/g, "");
}

function collectPeriodTokens(
  extra: ReadonlyArray<string> | undefined,
  defaults: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const set = new Set<string>();
  for (const token of [...(extra ?? []), ...defaults]) {
    const normalized = normalizeToken(token);
    if (normalized) set.add(normalized);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function stripMeridiem(
  raw: string,
  amTokens: ReadonlyArray<string>,
  pmTokens: ReadonlyArray<string>,
): { readonly core: string; readonly meridiem: "am" | "pm" | null } {
  const trimmed = raw.trim();
  const entries: ReadonlyArray<readonly [string, "am" | "pm"]> = [
    ...amTokens.map((token) => [token, "am"] as const),
    ...pmTokens.map((token) => [token, "pm"] as const),
  ].sort((a, b) => b[0].length - a[0].length);

  const parts = /^([^\d]*?)(\d[\d:.\shH]*\d|\d\s*[hH]|\d)([^\d]*)$/.exec(trimmed);
  if (!parts) return { core: trimmed, meridiem: null };

  const leadingRaw = parts[1] ?? "";
  const core = (parts[2] ?? "").trim();
  const trailingRaw = parts[3] ?? "";
  const leading = normalizeToken(leadingRaw);
  const trailing = normalizeToken(trailingRaw);

  if (leading && trailing) return { core: trimmed, meridiem: null };

  if (trailing) {
    for (const [token, period] of entries) {
      if (trailing === token) {
        return { core, meridiem: period };
      }
    }
    return { core: trimmed, meridiem: null };
  }

  if (leading) {
    for (const [token, period] of entries) {
      // Single-letter English tokens ("a"/"p") only make sense as suffixes, not prefixes.
      if (token.length === 1 && (token === "a" || token === "p")) continue;
      if (leading === token) {
        return { core, meridiem: period };
      }
    }
    return { core: trimmed, meridiem: null };
  }

  return { core, meridiem: null };
}

/**
 * Parses typed time text (e.g. "9", "930", "9:37pm", "21:30", "午前0:30")
 * into candidate `"HH:MM"` values ordered by likelihood.
 */
export function parseTimeCandidates(raw: string, options: TimeParseOptions): ReadonlyArray<string> {
  const trimmed = normalizeDigits(raw).trim();
  if (!trimmed) return [];

  const amTokens = collectPeriodTokens(options.amTokens, DEFAULT_AM_TOKENS);
  const pmTokens = collectPeriodTokens(options.pmTokens, DEFAULT_PM_TOKENS);
  const { core, meridiem } = stripMeridiem(trimmed, amTokens, pmTokens);

  let hours: number;
  let minutes: number;

  const separated = /^(\d{1,2})\s*[:.hH\s]\s*(\d{2})$/.exec(core);
  if (separated) {
    hours = Number(separated[1]);
    minutes = Number(separated[2]);
  } else {
    const compact = /^(\d{3,4})$/.exec(core);
    if (compact) {
      const digits = compact[1] ?? "";
      hours = Number(digits.slice(0, digits.length - 2));
      minutes = Number(digits.slice(-2));
    } else {
      const hourOnly = /^(\d{1,2})(?:\s*[hH])?$/.exec(core);
      if (!hourOnly) return [];
      hours = Number(hourOnly[1]);
      minutes = 0;
    }
  }

  if (minutes < 0 || minutes > 59) return [];

  if (meridiem !== null) {
    const minHour = options.hourCycle === "h11" ? 0 : 1;
    if (hours < minHour || hours > 12) return [];
    const resolvedHour = (hours % 12) + (meridiem === "pm" ? 12 : 0);
    return [formatHHMM(resolvedHour, minutes)];
  }

  if (hours < 0 || hours > 23) return [];

  if (!options.hour12 || hours === 0 || hours >= 13) {
    return [formatHHMM(hours, minutes)];
  }

  if (hours === 12) {
    // Bare "12" in 12-hour mode means noon first; explicit "12am" selects midnight.
    return [formatHHMM(12, minutes), formatHHMM(0, minutes)];
  }

  const amValue = formatHHMM(hours, minutes);
  const pmValue = formatHHMM(hours + 12, minutes);
  return options.preferredPeriod === "pm" ? [pmValue, amValue] : [amValue, pmValue];
}

export function parseTimeInput(raw: string, options: TimeParseOptions): string | null {
  return parseTimeCandidates(raw, options)[0] ?? null;
}

function squashForMatch(text: string, keepColon: boolean): string {
  const normalized = normalizeDigits(text).toLowerCase();
  if (keepColon) {
    return normalized.replaceAll(".", ":").replace(/[\s\u00a0\u202f]/g, "");
  }
  return normalized.replace(/[\s.:,\u00a0\u202f]/g, "");
}

function stripLeadingPeriodPrefix(
  squashedLabel: string,
  periodPrefixes: ReadonlyArray<string>,
): string {
  for (const prefix of periodPrefixes) {
    if (squashedLabel.startsWith(prefix)) {
      return squashedLabel.slice(prefix.length);
    }
  }
  return squashedLabel;
}

export function filterTimeOptions(params: {
  readonly query: string | null;
  readonly currentValue: string;
  readonly slots: ReadonlyArray<string>;
  readonly formatSlot: (value: string) => string;
  readonly parseOptions: TimeParseOptions;
}): ReadonlyArray<string> {
  const { query, currentValue, slots, formatSlot, parseOptions } = params;
  const normalizedCurrent = normalizeHHMM(currentValue);

  if (query === null || query.trim() === "") {
    return insertSortedTimeSlot(slots, normalizedCurrent);
  }

  const hasSeparator = /[:.：．]/.test(query);
  const squashedQuery = squashForMatch(query, hasSeparator);
  const hasDigits = /\d/.test(squashedQuery);

  const periodPrefixes = [...(parseOptions.amTokens ?? []), ...(parseOptions.pmTokens ?? [])]
    .map(normalizeToken)
    .filter((token) => token.length > 0)
    .sort((a, b) => b.length - a.length);

  const matches = slots.filter((slot) => {
    const formatted = formatSlot(slot);
    const squashedLabel = squashForMatch(formatted, hasSeparator);
    const squashedLabelNoPrefix = stripLeadingPeriodPrefix(squashedLabel, periodPrefixes);
    const squashedRaw = squashForMatch(slot, hasSeparator);
    const squashedRawNoLeadingZero = squashedRaw.startsWith("0")
      ? squashedRaw.slice(1)
      : squashedRaw;

    if (!hasDigits) {
      return squashedLabel.includes(squashedQuery);
    }

    return (
      squashedLabel.startsWith(squashedQuery) ||
      squashedLabelNoPrefix.startsWith(squashedQuery) ||
      squashedRaw.startsWith(squashedQuery) ||
      squashedRawNoLeadingZero.startsWith(squashedQuery)
    );
  });

  const candidates = parseTimeCandidates(query, parseOptions);
  if (candidates.length === 0) {
    if (parseOptions.hour12 && parseOptions.preferredPeriod === "pm") {
      const pmMatches = matches.filter((slot) => slot >= "12:00");
      const amMatches = matches.filter((slot) => slot < "12:00");
      return [...pmMatches, ...amMatches];
    }
    return matches;
  }

  // Put parsed candidates first in parser order so Enter and blur commit the same time.
  const remainingMatches = matches.filter((slot) => !candidates.includes(slot));
  return [...candidates, ...remainingMatches];
}
