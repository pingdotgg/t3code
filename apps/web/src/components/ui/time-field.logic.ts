export interface TimeParseOptions {
  readonly hour12: boolean;
  readonly amTokens?: ReadonlyArray<string>;
  readonly pmTokens?: ReadonlyArray<string>;
  readonly preferredPeriod?: "am" | "pm";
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

export function buildTimeSlots(stepMinutes = 15): ReadonlyArray<string> {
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

function normalizeFullWidth(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replaceAll("：", ":")
    .replaceAll("．", ".");
}

function normalizeToken(text: string): string {
  return normalizeFullWidth(text)
    .toLowerCase()
    .replace(/[\s.\u00a0\u202f]/g, "");
}

function normalizeComparable(text: string): string {
  return normalizeFullWidth(text)
    .toLowerCase()
    .replace(/[\s\u00a0\u202f]+/g, " ")
    .trim();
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
  return [...set].toSorted((a, b) => b.length - a.length);
}

function stripMeridiem(
  raw: string,
  amTokens: ReadonlyArray<string>,
  pmTokens: ReadonlyArray<string>,
): { readonly core: string; readonly meridiem: "am" | "pm" | null } {
  // Collapse internal spaces/dots inside trailing or leading meridiem tokens (e.g. "a. m.").
  const trimmed = normalizeFullWidth(raw).trim();
  const entries: ReadonlyArray<readonly [string, "am" | "pm"]> = [
    ...amTokens.map((token) => [token, "am"] as const),
    ...pmTokens.map((token) => [token, "pm"] as const),
  ].toSorted((a, b) => b[0].length - a[0].length);

  // Split leading non-digit text, numeric core, and trailing non-digit text.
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
 * Parses typed time text (e.g. "9", "930", "9:37pm", "21:30", "午前9:30") into
 * candidate `"HH:MM"` values ordered by likelihood.
 */
export function parseTimeCandidates(raw: string, options: TimeParseOptions): ReadonlyArray<string> {
  const trimmed = normalizeFullWidth(raw).trim();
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
    if (hours < 1 || hours > 12) return [];
    const resolvedHour = (hours % 12) + (meridiem === "pm" ? 12 : 0);
    return [formatHHMM(resolvedHour, minutes)];
  }

  if (hours < 0 || hours > 23) return [];

  if (!options.hour12 || hours === 0 || hours >= 13) {
    return [formatHHMM(hours, minutes)];
  }

  const amValue = formatHHMM(hours % 12, minutes);
  const pmValue = formatHHMM((hours % 12) + 12, minutes);
  return options.preferredPeriod === "pm" ? [pmValue, amValue] : [amValue, pmValue];
}

export function parseTimeInput(raw: string, options: TimeParseOptions): string | null {
  return parseTimeCandidates(raw, options)[0] ?? null;
}

function squashForMatch(text: string, keepColon: boolean): string {
  const normalized = normalizeFullWidth(text).toLowerCase();
  if (keepColon) {
    return normalized.replaceAll(".", ":").replace(/[\s\u00a0\u202f]/g, "");
  }
  return normalized.replace(/[\s.:,\u00a0\u202f]/g, "");
}

export function filterTimeOptions(params: {
  readonly query: string;
  readonly currentValue: string;
  readonly slots: ReadonlyArray<string>;
  readonly formatSlot: (value: string) => string;
  readonly parseOptions: TimeParseOptions;
}): ReadonlyArray<string> {
  const { query, currentValue, slots, formatSlot, parseOptions } = params;
  const normalizedCurrent = normalizeHHMM(currentValue);
  const formattedCurrent = normalizedCurrent ? formatSlot(normalizedCurrent) : "";
  const comparableQuery = normalizeComparable(query);

  if (!comparableQuery || comparableQuery === normalizeComparable(formattedCurrent)) {
    return insertSortedTimeSlot(slots, normalizedCurrent);
  }

  const hasSeparator = /[:.：．]/.test(query);
  const squashedQuery = squashForMatch(query, hasSeparator);
  const hasDigits = /\d/.test(squashedQuery);

  const matches = slots.filter((slot) => {
    const formatted = formatSlot(slot);
    const squashedLabel = squashForMatch(formatted, hasSeparator);
    const squashedRaw = squashForMatch(slot, hasSeparator);
    const squashedRawNoLeadingZero = squashedRaw.startsWith("0")
      ? squashedRaw.slice(1)
      : squashedRaw;

    if (!hasDigits) {
      return squashedLabel.includes(squashedQuery);
    }

    return (
      squashedLabel.startsWith(squashedQuery) ||
      squashedRaw.startsWith(squashedQuery) ||
      squashedRawNoLeadingZero.startsWith(squashedQuery)
    );
  });

  const candidates = parseTimeCandidates(query, parseOptions);
  if (candidates.length === 0) return matches;

  const extraCandidates = candidates.filter((candidate) => !matches.includes(candidate));
  return extraCandidates.length > 0 ? [...extraCandidates, ...matches] : matches;
}
