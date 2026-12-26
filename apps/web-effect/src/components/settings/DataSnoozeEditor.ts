import type * as Html from "effect/ui/html/Html";
import {
  resolveSnoozePreset,
  resolveSnoozePresets,
  snoozePresetId,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESET_MINUTES,
  MAX_SNOOZE_PRESETS,
  SnoozePresetDay,
  SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, plural } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";

import { Button, Input, NumberField } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { SettingsSelect } from "./DataSelect.ts";

// apps/web's SnoozePresetsSettings: each snooze option edits in place (when, amount or time,
// unit) with a live preview of what the menu will show. Rows keep stable keys so a row's unit
// choice and half-typed amount stay with it through removals and re-sorts.

export const UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;
export type DurationUnit = keyof typeof UNIT_MINUTES;
const DURATION_UNITS = ["minutes", "hours", "days"] as const;
const UNIT_LABELS: Record<DurationUnit, (values: { readonly count: number }) => Marked> = {
  minutes: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { one: "minute", other: "minutes" })}`,
  hours: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { one: "hour", other: "hours" })}`,
  days: ({ count }: { readonly count: number }) =>
    msg({
      context: "after In, as in: In 2 days",
    })`${plural({ count }, { one: "day", other: "days" })}`,
};
const WHEN_LABELS: Record<"after" | "today" | "tomorrow", Marked> = {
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
const WHEN_VALUES = ["after", ...SnoozePresetDay.literals] as const;
type When = (typeof WHEN_VALUES)[number];
const isSnoozePresetDay = Schema.is(SnoozePresetDay);

function whenLabel(value: When, m: Messages, locale: string | undefined): string {
  if (value === "after" || value === "today" || value === "tomorrow") return m(WHEN_LABELS[value]);
  const name = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    WEEKDAY_DATES[value],
  );
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}

// Offered in order when adding, skipping any already in the list.
const ADD_CANDIDATES: ReadonlyArray<SnoozePresetSetting> = [
  ...DEFAULT_SNOOZE_PRESETS,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 24 * 60 },
];

export function splitMinutes(minutes: number): { amount: number; unit: DurationUnit } {
  if (minutes % UNIT_MINUTES.days === 0)
    return { amount: minutes / UNIT_MINUTES.days, unit: "days" };
  if (minutes % UNIT_MINUTES.hours === 0)
    return { amount: minutes / UNIT_MINUTES.hours, unit: "hours" };
  return { amount: minutes, unit: "minutes" };
}

export function nextSnoozeCandidate(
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

const presetIds = (presets: ReadonlyArray<SnoozePresetSetting>) =>
  presets.map(snoozePresetId).join("|");

/** Row order is only display order, so it does not make a list differ from the defaults. */
export function sameSnoozeChoices(
  left: ReadonlyArray<SnoozePresetSetting>,
  right: ReadonlyArray<SnoozePresetSetting> = DEFAULT_SNOOZE_PRESETS,
): boolean {
  const ids = (presets: ReadonlyArray<SnoozePresetSetting>) =>
    presets.map(snoozePresetId).toSorted().join("|");
  return ids(left) === ids(right);
}

export const SnoozeRows = Schema.Struct({
  presets: Schema.Array(SnoozePresetSetting),
  keys: Schema.Array(Schema.Number),
  nextKey: Schema.Number,
  /** Writes not yet echoed back by the server, oldest first. */
  written: Schema.Array(Schema.String),
  /** Per row key: the unit the user chose, kept while stepping so 60 minutes stays minutes. */
  units: Schema.Record(Schema.String, Schema.Literals(DURATION_UNITS)),
  /** Per row key: the other kind's last value, so a misclick on "When" can be undone. */
  memory: Schema.Record(
    Schema.String,
    Schema.Struct({ minutes: Schema.Number, time: Schema.String }),
  ),
});
export type SnoozeRows = typeof SnoozeRows.Type;

export const EMPTY_SNOOZE_ROWS: SnoozeRows = {
  presets: [],
  keys: [],
  nextKey: 0,
  written: [],
  units: {},
  memory: {},
};

/** Orders rows the way the menu lists them: soonest wake first, a passed "Today" last. */
export function sortSnoozeRows(rows: SnoozeRows, now: Date): SnoozeRows {
  const order = rows.presets
    .map((preset, index) => ({
      index,
      wake: resolveSnoozePreset(preset, now)?.snoozedUntil ?? null,
    }))
    .toSorted((a, b) =>
      a.wake === b.wake ? 0 : a.wake === null ? 1 : b.wake === null ? -1 : a.wake < b.wake ? -1 : 1,
    );
  return {
    ...rows,
    presets: order.map(({ index }) => rows.presets[index]!),
    keys: order.map(({ index }) => rows.keys[index]!),
  };
}

/** Fresh, sorted rows for a list that came from somewhere other than this editor. */
export function adoptSnoozeRows(
  rows: SnoozeRows,
  presets: ReadonlyArray<SnoozePresetSetting>,
  now: Date,
): SnoozeRows {
  return sortSnoozeRows(
    {
      ...EMPTY_SNOOZE_ROWS,
      presets,
      keys: presets.map((_, index) => rows.nextKey + index),
      nextKey: rows.nextKey + presets.length,
    },
    now,
  );
}

/**
 * Reads a server value against this editor's writes in flight: matching one acknowledges it and
 * every earlier write; anything else came from elsewhere and replaces the rows.
 */
export function reconcileSnoozeRows(
  rows: SnoozeRows,
  saved: ReadonlyArray<SnoozePresetSetting>,
  now: Date,
): SnoozeRows {
  const id = presetIds(saved);
  const acknowledged = rows.written.indexOf(id);
  if (acknowledged !== -1) return { ...rows, written: rows.written.slice(acknowledged + 1) };
  if (rows.written.length === 0 && presetIds(rows.presets) === id) return rows;
  return carrySnoozeRows(rows, saved, now);
}

/**
 * Rows for a list that changed elsewhere: each option equal to one already shown keeps that
 * row's key, so its half-typed field survives. The rest get fresh keys.
 */
function carrySnoozeRows(
  rows: SnoozeRows,
  presets: ReadonlyArray<SnoozePresetSetting>,
  now: Date,
): SnoozeRows {
  const claimed = new Set<number>();
  let nextKey = rows.nextKey;
  const keys = presets.map((preset) => {
    const id = snoozePresetId(preset);
    const index = rows.presets.findIndex(
      (candidate, at) => !claimed.has(at) && snoozePresetId(candidate) === id,
    );
    if (index === -1) return nextKey++;
    claimed.add(index);
    return rows.keys[index] ?? nextKey++;
  });
  const kept = <A>(record: Readonly<Record<string, A>>) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => keys.includes(Number(key))));
  return sortSnoozeRows(
    {
      ...EMPTY_SNOOZE_ROWS,
      presets,
      keys,
      nextKey,
      units: kept(rows.units),
      memory: kept(rows.memory),
    },
    now,
  );
}

/** Rows after a local edit, with the write recorded so its echo is recognized. */
export function writeSnoozeRows(rows: SnoozeRows, next: Partial<SnoozeRows>): SnoozeRows {
  const presets = next.presets ?? rows.presets;
  return { ...rows, ...next, written: [...rows.written, presetIds(presets)] };
}

export function snoozeRowIndex(rows: SnoozeRows, key: number): number {
  return rows.keys.indexOf(key);
}

export function rowUnit(rows: SnoozeRows, key: number, minutes: number): DurationUnit {
  const chosen = rows.units[String(key)];
  return chosen !== undefined && minutes % UNIT_MINUTES[chosen] === 0
    ? chosen
    : splitMinutes(minutes).unit;
}

/** The preset after picking "When", using the row's memory for the kind it switches to. */
export function withWhen(
  rows: SnoozeRows,
  key: number,
  preset: SnoozePresetSetting,
  when: string,
): SnoozePresetSetting | null {
  const memory = rows.memory[String(key)] ?? { minutes: 60, time: "09:00" };
  if (when === "after")
    return preset.kind === "after" ? preset : { kind: "after", minutes: memory.minutes };
  if (!isSnoozePresetDay(when)) return null;
  return { kind: "at", day: when, time: preset.kind === "at" ? preset.time : memory.time };
}

export function rememberKind(
  rows: SnoozeRows,
  key: number,
  preset: SnoozePresetSetting,
): SnoozeRows["memory"] {
  const memory = rows.memory[String(key)] ?? { minutes: 60, time: "09:00" };
  return {
    ...rows.memory,
    [String(key)]:
      preset.kind === "after"
        ? { ...memory, minutes: preset.minutes }
        : { ...memory, time: preset.time },
  };
}

export function clampAmount(amount: number, unit: DurationUnit): number {
  const max = Math.floor(MAX_SNOOZE_PRESET_MINUTES / UNIT_MINUTES[unit]);
  return Math.min(max, Math.max(1, Math.round(amount)));
}

export interface SnoozeEditorHandlers<M> {
  readonly onWhen: (key: number, when: string) => M;
  readonly onTime: (key: number, time: string) => M;
  readonly onAmount: (key: number, amount: number | null) => M;
  readonly onUnit: (key: number, unit: DurationUnit) => M;
  readonly onRemove: (key: number) => M;
  readonly onAdd: M;
  /** Focus left the list: rows re-sort then, so one never moves under the pointer mid-edit. */
  readonly onSettle: M;
}

/** The list of editable options, their previews, the menu summary and "Add option". */
export const SnoozePresetList = <M>(
  h: Html.H<M>,
  options: {
    readonly m: Messages;
    readonly locale: string | undefined;
    readonly rows: SnoozeRows;
    readonly handlers: SnoozeEditorHandlers<M>;
    /** The time presets wake from, as the settings read it. */
    readonly now: Date;
  },
) => {
  const { m, rows, handlers, now } = options;
  const seenIds = new Set<string>();
  const seenWakes = new Set<string>();
  const previews = rows.presets.map((preset) => {
    const resolved = resolveSnoozePreset(preset, now, undefined, m, options.locale);
    if (resolved === null) return { text: m(msg("Passed for today")) } as const;
    if (seenIds.has(resolved.id)) return { text: m(msg("Duplicate of an option above")) } as const;
    if (seenWakes.has(resolved.snoozedUntil))
      return { text: m(msg("Same time as an option above")) } as const;
    seenIds.add(resolved.id);
    seenWakes.add(resolved.snoozedUntil);
    return { label: resolved.label, when: resolved.whenLabel } as const;
  });
  const menuPresets = resolveSnoozePresets(
    now,
    { presets: rows.presets, ...(options.locale ? { locale: options.locale } : {}) },
    m,
  );
  const repeated = new Set(
    menuPresets
      .map((preset) => preset.label)
      .filter((label, index, labels) => labels.indexOf(label) !== index),
  );
  const menuOrder = menuPresets.map((preset) =>
    repeated.has(preset.label) ? `${preset.label} ${preset.whenLabel}` : preset.label,
  );
  const full = rows.presets.length >= MAX_SNOOZE_PRESETS;

  return h.div
    .class("flex flex-col gap-1.5 pt-3 pb-2")
    .on("focusout", ({ within }) => (within ? undefined : handlers.onSettle))
    .children(
      rows.presets.map((preset, index) => {
        const key = rows.keys[index]!;
        const preview = previews[index]!;
        const when: When = preset.kind === "after" ? "after" : preset.day;
        return h.div
          .key(String(key))
          .attr("role", "group")
          .attr("aria-label", m(msg`Snooze option ${{ number: index + 1 }}`))
          .class("flex flex-wrap items-center gap-2")
          .children(
            h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
              SettingsSelect(h, {
                key: `when-${key}`,
                width: "w-32",
                label: m(msg("When")),
                value: when,
                options: WHEN_VALUES.map((value) => ({
                  value,
                  label: whenLabel(value, m, options.locale),
                })),
                onChange: (value) => handlers.onWhen(key, value),
              }),
              preset.kind === "after"
                ? durationFields(h, { m, key, minutes: preset.minutes, rows, handlers })
                : h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
                    h.span
                      .class("text-xs text-muted-foreground")
                      .children(
                        m(msg({ context: "before a time of day, as in: Monday at 09:00" })`at`),
                      ),
                    Input(h, {
                      value: preset.time,
                      onUpdate: (value) =>
                        /^\d{2}:\d{2}$/.test(value) ? handlers.onTime(key, value) : undefined,
                      size: "sm",
                      width: "w-32",
                    })
                      .attr("type", "time")
                      .attr("aria-label", m(msg({ context: "time of day" })`Time`)),
                  ),
            ),
            h.div
              .class("ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground")
              .children(
                "text" in preview
                  ? h.span.attr("dir", "auto").class("truncate").children(preview.text)
                  : h.span
                      .class("truncate")
                      .children(
                        h.span.class("text-foreground").children(preview.label),
                        h.span.class("ps-2 tabular-nums").children(preview.when),
                      ),
                Button(h, {
                  variant: "ghost-muted",
                  size: "icon-sm",
                  onPress: handlers.onRemove(key),
                })
                  .attr("aria-label", m(msg`Remove snooze option ${{ number: index + 1 }}`))
                  .children(Icons.x(h, 16)),
              ),
          );
      }),
      h.p
        .class("text-xs text-muted-foreground")
        .children(
          menuOrder.length === 0
            ? m(msg("Menus offer only Custom…"))
            : m(msg`Menu now: ${{ options: menuOrder.join(" · ") }}`),
        ),
      h.div.children(
        // Focusable while disabled: dropping focus would read as leaving the list, which sorts it.
        Button(h, {
          variant: "ghost-muted",
          size: "compact",
          disabled: full,
          focusableWhenDisabled: true,
          onPress: handlers.onAdd,
        }).children(Icons.plus(h, 16), m(msg("Add option"))),
        full
          ? h.span
              .class("ps-2 text-xs text-muted-foreground")
              .children(m(msg`Up to ${{ count: MAX_SNOOZE_PRESETS }} options`))
          : null,
      ),
    );
};

const durationFields = <M>(
  h: Html.H<M>,
  options: {
    readonly m: Messages;
    readonly key: number;
    readonly minutes: number;
    readonly rows: SnoozeRows;
    readonly handlers: SnoozeEditorHandlers<M>;
  },
) => {
  const { m, key, handlers } = options;
  const unit = rowUnit(options.rows, key, options.minutes);
  const amount = options.minutes / UNIT_MINUTES[unit];
  return h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
    NumberField.Root(h, {
      key: `amount-${key}`,
      props: {
        value: amount,
        min: 1,
        max: Math.floor(MAX_SNOOZE_PRESET_MINUTES / UNIT_MINUTES[unit]),
        step: 1,
      },
      onEmit: NumberField.events(h, {
        onUpdate: () => undefined,
        onCommit: (value) => handlers.onAmount(key, value),
      }),
      view: (numberField) =>
        numberField
          .root(h.div.class("w-32"))
          .children(
            NumberField.Group(h, numberField, { label: m(msg("Amount")), size: "sm", resolve: m }),
          ),
    }),
    SettingsSelect<M, DurationUnit>(h, {
      key: `unit-${key}`,
      width: "w-28",
      label: m(msg({ context: "unit of time" })`Unit`),
      value: unit,
      options: DURATION_UNITS.map((value) => ({
        value,
        label: m(UNIT_LABELS[value]({ count: amount })),
      })),
      onChange: (value) => handlers.onUnit(key, value),
    }),
  );
};
