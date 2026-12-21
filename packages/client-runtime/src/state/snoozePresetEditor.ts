// oxlint-disable effecttsgo/global-date -- Weekday names come from fixed UTC dates and Intl.
import {
  DEFAULT_SNOOZE_PRESETS,
  SnoozePresetDay,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg, plural, type M, type Msg } from "gt-i18n";

import { resolveSnoozePreset, snoozePresetId } from "./threadSettled.ts";

export const SNOOZE_UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;
export type SnoozeDurationUnit = keyof typeof SNOOZE_UNIT_MINUTES;

export const SNOOZE_PRESET_WHEN_VALUES = ["after", ...SnoozePresetDay.literals] as const;
export type SnoozePresetWhen = (typeof SNOOZE_PRESET_WHEN_VALUES)[number];

const UNIT_LABELS: Record<SnoozeDurationUnit, (values: { count: number }) => string | Msg> = {
  minutes: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "minute", other: "minutes" })}`,
  hours: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "hour", other: "hours" })}`,
  days: ({ count }: { count: number }) =>
    msg({
      context: "after In, as in: In 2 days",
    })`${plural({ count }, { one: "day", other: "days" })}`,
};

/** "minutes", "hours" or "days", pluralized for the amount beside it. */
export function snoozeUnitLabel(unit: SnoozeDurationUnit, count: number, resolve: M): string {
  return resolve(UNIT_LABELS[unit]({ count }));
}

const WHEN_LABELS: Record<"after" | "today" | "tomorrow", string | Msg> = {
  after: msg({ context: "snooze for a duration, as in: In 2 hours" })`In`,
  today: msg("Today"),
  tomorrow: msg("Tomorrow"),
};
// 2024-01-01 was a Monday.
const WEEKDAY_DATES: Record<Exclude<SnoozePresetDay, "today" | "tomorrow">, Date> = {
  monday: new Date(Date.UTC(2024, 0, 1)),
  tuesday: new Date(Date.UTC(2024, 0, 2)),
  wednesday: new Date(Date.UTC(2024, 0, 3)),
  thursday: new Date(Date.UTC(2024, 0, 4)),
  friday: new Date(Date.UTC(2024, 0, 5)),
  saturday: new Date(Date.UTC(2024, 0, 6)),
  sunday: new Date(Date.UTC(2024, 0, 7)),
};

/** "In", "Today", "Tomorrow", or the weekday's full name in `locale`. */
export function snoozePresetWhenLabel(value: SnoozePresetWhen, resolve: M, locale: string): string {
  if (value === "after" || value === "today" || value === "tomorrow") {
    return resolve(WHEN_LABELS[value]);
  }
  const name = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    WEEKDAY_DATES[value],
  );
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}

export function snoozePresetWhen(preset: SnoozePresetSetting): SnoozePresetWhen {
  return preset.kind === "after" ? "after" : preset.day;
}

/** The largest unit that divides the duration evenly. */
export function splitSnoozeMinutes(minutes: number): {
  readonly amount: number;
  readonly unit: SnoozeDurationUnit;
} {
  if (minutes % SNOOZE_UNIT_MINUTES.days === 0) {
    return { amount: minutes / SNOOZE_UNIT_MINUTES.days, unit: "days" };
  }
  if (minutes % SNOOZE_UNIT_MINUTES.hours === 0) {
    return { amount: minutes / SNOOZE_UNIT_MINUTES.hours, unit: "hours" };
  }
  return { amount: minutes, unit: "minutes" };
}

// Offered in order when adding, skipping any already in the list.
const ADD_CANDIDATES: ReadonlyArray<SnoozePresetSetting> = [
  ...DEFAULT_SNOOZE_PRESETS,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 24 * 60 },
];

export function nextSnoozePresetCandidate(
  presets: ReadonlyArray<SnoozePresetSetting>,
): SnoozePresetSetting {
  const used = new Set(presets.map(snoozePresetId));
  return (
    ADD_CANDIDATES.find((candidate) => !used.has(snoozePresetId(candidate))) ?? {
      kind: "after",
      minutes: 60,
    }
  );
}

// Row order is only display order, so it does not make a list differ from the defaults.
export function sameSnoozePresets(
  left: ReadonlyArray<SnoozePresetSetting>,
  right: ReadonlyArray<SnoozePresetSetting>,
) {
  // Hermes has no `toSorted`.
  const ids = (presets: ReadonlyArray<SnoozePresetSetting>) => presets.map(snoozePresetId).sort();
  return Equal.equals(ids(left), ids(right));
}

export interface SnoozeKindMemory {
  readonly minutes: number;
  readonly time: string;
}

export const DEFAULT_SNOOZE_KIND_MEMORY: SnoozeKindMemory = { minutes: 60, time: "09:00" };

const isSnoozePresetDay = Schema.is(SnoozePresetDay);

/** Moves an option to another "When", keeping its time or falling back to the remembered one. */
export function snoozePresetWithWhen(
  preset: SnoozePresetSetting,
  when: string,
  memory: SnoozeKindMemory = DEFAULT_SNOOZE_KIND_MEMORY,
): SnoozePresetSetting | null {
  if (when === "after") {
    return preset.kind === "after" ? preset : { kind: "after", minutes: memory.minutes };
  }
  if (!isSnoozePresetDay(when)) return null;
  return { kind: "at", day: when, time: preset.kind === "at" ? preset.time : memory.time };
}

export type SnoozePresetPreview =
  | { readonly kind: "menu"; readonly label: string; readonly when: string }
  | { readonly kind: "passed" | "duplicate" | "same-time" };

/** What each option adds to the snooze menu right now, or why it adds nothing. */
export function snoozePresetPreviews(
  presets: ReadonlyArray<SnoozePresetSetting>,
  now: Date,
  formatTime: ((date: Date) => string) | undefined,
  resolve: M,
  locale?: string,
): ReadonlyArray<SnoozePresetPreview> {
  const seenIds = new Set<string>();
  const seenWakes = new Set<string>();
  return presets.map((preset): SnoozePresetPreview => {
    const resolved = resolveSnoozePreset(preset, now, formatTime, resolve, locale);
    if (resolved === null) return { kind: "passed" };
    if (seenIds.has(resolved.id)) return { kind: "duplicate" };
    if (seenWakes.has(resolved.snoozedUntil)) return { kind: "same-time" };
    seenIds.add(resolved.id);
    seenWakes.add(resolved.snoozedUntil);
    return { kind: "menu", label: resolved.label, when: resolved.whenLabel };
  });
}
