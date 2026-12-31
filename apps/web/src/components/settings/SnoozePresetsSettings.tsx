import { useState } from "react";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESET_MINUTES,
  MAX_SNOOZE_PRESETS,
  SnoozePresetDay,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import {
  resolveSnoozePreset,
  resolveSnoozePresets,
  snoozePresetId,
} from "@t3tools/client-runtime/state/thread-settled";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useLocale, useMessages, Var, plural, type Msg } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import {
  carrySnoozeRowKeys,
  reconcileSnoozeDraft,
  sortSnoozeRows,
} from "./SnoozePresetsSettings.logic";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;
type DurationUnit = keyof typeof UNIT_MINUTES;
const UNIT_LABELS: Record<DurationUnit, (values: { count: number }) => string | Msg> = {
  minutes: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "minute", other: "minutes" })}`,
  hours: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "hour", other: "hours" })}`,
  days: ({ count }: { count: number }) =>
    msg({
      context: "after In, as in: In 2 days",
    })`${plural({ count }, { one: "day", other: "days" })}`,
};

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

function whenLabel(
  value: "after" | SnoozePresetDay,
  resolve: (message: string | Msg) => string,
  locale: string,
): string {
  if (value === "after" || value === "today" || value === "tomorrow") {
    return resolve(WHEN_LABELS[value]);
  }
  const name = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    WEEKDAY_DATES[value],
  );
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}
const WHEN_VALUES = ["after", ...SnoozePresetDay.literals] as const;

// Offered in order when adding, skipping any already in the list.
const ADD_CANDIDATES: ReadonlyArray<SnoozePresetSetting> = [
  ...DEFAULT_SNOOZE_PRESETS,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 24 * 60 },
];

// Minutes up to an hour, then quarter hours up to three hours; hours up to two days; days up to
// the cap. Amounts outside that, such as a saved 100 minutes, are listed as extras.
function amountChoices(unit: DurationUnit, extras: number[]): number[] {
  const last = { minutes: 59, hours: 47, days: MAX_SNOOZE_PRESET_MINUTES / UNIT_MINUTES.days }[
    unit
  ];
  const choices = Array.from({ length: last }, (_, index) => index + 1);
  if (unit === "minutes") choices.push(75, 90, 105, 135, 150, 165);
  const missing = extras.filter((value) => Number.isInteger(value) && !choices.includes(value));
  return [...choices, ...new Set(missing)].sort((a, b) => a - b);
}

function splitMinutes(minutes: number): { amount: number; unit: DurationUnit } {
  if (minutes % UNIT_MINUTES.days === 0)
    return { amount: minutes / UNIT_MINUTES.days, unit: "days" };
  if (minutes % UNIT_MINUTES.hours === 0) {
    return { amount: minutes / UNIT_MINUTES.hours, unit: "hours" };
  }
  return { amount: minutes, unit: "minutes" };
}

function nextCandidate(presets: ReadonlyArray<SnoozePresetSetting>): SnoozePresetSetting {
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
  const ids = (presets: ReadonlyArray<SnoozePresetSetting>) =>
    presets.map(snoozePresetId).toSorted();
  return Equal.equals(ids(left), ids(right));
}

const isSnoozePresetDay = Schema.is(SnoozePresetDay);

type AfterPreset = Extract<SnoozePresetSetting, { kind: "after" }>;

interface KindMemory {
  readonly after: AfterPreset;
  readonly time: string;
}

function withWhen(
  preset: SnoozePresetSetting,
  when: string,
  memory: KindMemory,
): SnoozePresetSetting | null {
  if (when === "after") {
    if (preset.kind === "after") return preset;
    return memory.after.time === undefined ? memory.after : { ...memory.after, time: preset.time };
  }
  if (!isSnoozePresetDay(when)) return null;
  return { kind: "at", day: when, time: preset.time ?? memory.time };
}

/**
 * Edits the snooze menu's options. Rows sort by wake time like the menu, but only when focus
 * leaves the list, so a row never moves under the pointer mid-edit.
 */
export function SnoozePresetsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const saved = settings.snoozePresets;
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}Z`);
  // Edits build on a local draft, so a second edit before the first save echoes back
  // does not restore what the first one changed. Echoes of our own writes keep the draft.
  // Row keys survive removals and sorts, so a row's in-progress field state stays with it.
  // One state, so a sort queued in the same event as an edit applies on top of it.
  const [rows, setRows] = useState(() =>
    sortSnoozeRows(
      saved,
      saved.map((_, index) => index),
      now,
    ),
  );
  const { presets, keys } = rows;
  const [nextKey, setNextKey] = useState(saved.length);
  // Null forces the next render to adopt the saved value, as after a failed write.
  const [savedSource, setSavedSource] = useState<ReadonlyArray<SnoozePresetSetting> | null>(saved);
  // Environments disagree, so equal-looking edits and Reset must still write to all of them.
  const mixed = useScopedSettingsMixed(["snoozePresets"]);
  const [written, setWritten] = useState<ReadonlyArray<ReadonlyArray<SnoozePresetSetting>>>([]);
  const freshKeys = (count: number) => {
    setNextKey(nextKey + count);
    return Array.from({ length: count }, (_, index) => nextKey + index);
  };
  if (!Equal.equals(savedSource, saved)) {
    setSavedSource(saved);
    const reconciled = reconcileSnoozeDraft(written, saved);
    if (reconciled.adopt) {
      setWritten([]);
      setRows(sortSnoozeRows(saved, carrySnoozeRowKeys(rows, saved, freshKeys), now));
    } else {
      setWritten(reconciled.pending);
    }
  }
  const save = (
    snoozePresets: ReadonlyArray<SnoozePresetSetting>,
    nextKeys: ReadonlyArray<number> = keys,
  ) => {
    if (!mixed && Equal.equals(snoozePresets, presets)) return;
    setRows({ presets: snoozePresets, keys: nextKeys });
    setWritten((previous) => [...previous, snoozePresets]);
    updateSettings(
      { snoozePresets },
      {
        onFailed: () => {
          setWritten([]);
          setSavedSource(null);
        },
      },
    );
  };
  const replaceAt = (index: number, next: SnoozePresetSetting) =>
    save(presets.map((preset, candidate) => (candidate === index ? next : preset)));

  return (
    <SettingsRow
      serverScoped
      settingKeys={["snoozePresets"]}
      {...searchableSetting("snooze-options")}
      description={gt`Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.`}
      resetAction={
        !mixed && sameSnoozePresets(presets, DEFAULT_SNOOZE_PRESETS) ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset snooze options to default`}
            onClick={() => {
              const sorted = sortSnoozeRows(
                DEFAULT_SNOOZE_PRESETS,
                freshKeys(DEFAULT_SNOOZE_PRESETS.length),
                now,
              );
              save(sorted.presets, sorted.keys);
            }}
          />
        )
      }
    >
      <SnoozePresetList
        presets={presets}
        keys={keys}
        timestampFormat={settings.timestampFormat}
        onChange={replaceAt}
        onRemove={(index) =>
          save(
            presets.filter((_, candidate) => candidate !== index),
            keys.filter((_, candidate) => candidate !== index),
          )
        }
        onAdd={() => save([...presets, nextCandidate(presets)], [...keys, ...freshKeys(1)])}
        onSettle={() => setRows((current) => sortSnoozeRows(current.presets, current.keys, now))}
      />
    </SettingsRow>
  );
}

function SnoozePresetList(props: {
  presets: ReadonlyArray<SnoozePresetSetting>;
  keys: ReadonlyArray<number>;
  timestampFormat: Parameters<typeof formatShortTimestamp>[1];
  onChange: (index: number, preset: SnoozePresetSetting) => void;
  onRemove: (index: number) => void;
  onAdd: () => void;
  onSettle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}Z`);
  const formatTime = (date: Date) =>
    formatShortTimestamp(date.toISOString(), props.timestampFormat, locale);
  const seenIds = new Set<string>();
  const seenWakes = new Set<string>();
  const previews = props.presets.map((preset) => {
    const resolved = resolveSnoozePreset(preset, now, formatTime, m, locale);
    if (resolved === null) return { tone: "muted", text: gt`Passed for today` } as const;
    if (seenIds.has(resolved.id)) {
      return { tone: "muted", text: gt`Duplicate of an option above` } as const;
    }
    if (seenWakes.has(resolved.snoozedUntil)) {
      return { tone: "muted", text: gt`Same time as an option above` } as const;
    }
    seenIds.add(resolved.id);
    seenWakes.add(resolved.snoozedUntil);
    return { tone: "menu", label: resolved.label, when: resolved.whenLabel } as const;
  });

  const menuPresets = resolveSnoozePresets(now, { presets: props.presets, formatTime, locale }, m);
  const repeatedLabels = new Set(
    menuPresets
      .map((preset) => preset.label)
      .filter((label, index, labels) => labels.indexOf(label) !== index),
  );
  const menuOrder = menuPresets.map((preset) =>
    repeatedLabels.has(preset.label) ? `${preset.label} ${preset.whenLabel}` : preset.label,
  );

  return (
    <div
      className="flex flex-col gap-1 pt-3 pb-2"
      onBlur={(event) => {
        const list = event.currentTarget;
        const next = event.relatedTarget;
        if (list.contains(next)) return;
        // Select popups portal out of the list, so focus moving into one is not leaving it.
        if (next instanceof Element && next.closest('[data-slot="select-popup"]')) return;
        // Adding or removing a time replaces the pressed button, so focus is checked once its
        // replacement has taken it.
        queueMicrotask(() => {
          if (!list.contains(document.activeElement)) props.onSettle();
        });
      }}
    >
      {props.presets.map((preset, index) => {
        const preview = previews[index]!;
        return (
          <div
            key={props.keys[index]}
            role="group"
            aria-label={gt`Snooze option ${{ number: index + 1 }}`}
            className="group/snooze-option @container/snooze-option flex flex-wrap items-center gap-x-2 gap-y-1"
          >
            <SnoozePresetFields preset={preset} onChange={(next) => props.onChange(index, next)} />
            {/* Narrow rows put the preview on its own line, starting under the field. */}
            <div className="ml-auto flex min-w-0 items-center gap-1 text-xs text-muted-foreground @max-[36rem]/snooze-option:ml-0 @max-[36rem]/snooze-option:basis-full @max-[36rem]/snooze-option:pb-2">
              {preview.tone === "menu" ? (
                <span className="truncate">
                  <span className="text-foreground">{preview.label}</span>
                  <span className="ps-2 tabular-nums">{preview.when}</span>
                </span>
              ) : (
                <span dir="auto" className="truncate">
                  {preview.text}
                </span>
              )}
              {/* Hidden until hover or focus, except on touch screens, which cannot hover. */}
              <span className="ml-auto flex opacity-0 group-hover/snooze-option:opacity-100 group-focus-within/snooze-option:opacity-100 any-pointer-coarse:opacity-100">
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  aria-label={gt`Remove snooze option ${{ number: index + 1 }}`}
                  onClick={() => props.onRemove(index)}
                >
                  <XIcon />
                </Button>
              </span>
            </div>
          </div>
        );
      })}
      <p className="text-xs text-muted-foreground">
        {menuOrder.length === 0
          ? gt`Menus offer only Custom…`
          : gt`Menu now: ${{ options: menuOrder.join(" · ") }}`}
      </p>
      <div>
        <Button
          variant="ghost-muted"
          size="compact"
          // Not `disabled`: that drops focus, which the list would read as leaving it and sort.
          aria-disabled={props.presets.length >= MAX_SNOOZE_PRESETS || undefined}
          onClick={props.presets.length >= MAX_SNOOZE_PRESETS ? undefined : props.onAdd}
        >
          <PlusIcon />
          <T>Add option</T>
        </Button>
        {props.presets.length >= MAX_SNOOZE_PRESETS ? (
          <span className="ps-2 text-xs text-muted-foreground">
            <T>
              Up to <Var>{MAX_SNOOZE_PRESETS}</Var> options
            </T>
          </span>
        ) : null}
      </div>
    </div>
  );
}

function SnoozePresetFields(props: {
  preset: SnoozePresetSetting;
  onChange: (preset: SnoozePresetSetting) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { preset } = props;
  const when = preset.kind === "after" ? "after" : preset.day;
  // Switching between a duration and a set time, or dropping a duration's time, keeps the last
  // value, so a misclick can be undone without retyping it.
  const [memory, setMemory] = useState<KindMemory>({
    after: { kind: "after", minutes: 60 },
    time: "09:00",
  });
  // Kept here rather than in the duration fields, so a trip through another When keeps them.
  // A saved amount the lists lack stays pickable after changing it, so the change can be undone.
  const [savedMinutes] = useState(preset.kind === "after" ? preset.minutes : undefined);
  // A time dropped by switching to minutes or hours comes back when switching back to days.
  const [unitDroppedTime, setUnitDroppedTime] = useState<string>();
  const onChange = (next: SnoozePresetSetting) => {
    const after = preset.kind === "after" && next.kind === "at" ? preset : memory.after;
    const time = next.time === undefined ? (preset.time ?? memory.time) : memory.time;
    if (after !== memory.after || time !== memory.time) setMemory({ after, time });
    props.onChange(next);
  };
  return (
    <InputGroup className="w-fit max-w-full flex-wrap overflow-hidden">
      <Select
        value={when}
        items={Object.fromEntries(WHEN_VALUES.map((value) => [value, whenLabel(value, m, locale)]))}
        onValueChange={(value) => {
          const next = value === null ? null : withWhen(preset, value, memory);
          if (next) onChange(next);
        }}
      >
        <SelectTrigger variant="ghost" size="sm" aria-label={gt`When`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {WHEN_VALUES.map((value) => (
            <SelectItem hideIndicator key={value} value={value}>
              {whenLabel(value, m, locale)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Separator orientation="vertical" />
      {preset.kind === "after" ? (
        <DurationFields
          preset={preset}
          addTime={memory.time}
          savedMinutes={savedMinutes}
          unitDroppedTime={unitDroppedTime}
          onUnitDroppedTime={setUnitDroppedTime}
          onChange={onChange}
        />
      ) : (
        <TimeOfDayField time={preset.time} onChange={(time) => onChange({ ...preset, time })} />
      )}
    </InputGroup>
  );
}

function TimeOfDayField(props: {
  time: string;
  onChange: (time: string) => void;
  onRemove?: () => void;
  autoFocus?: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center ps-2">
      <span className="text-muted-foreground">
        {gt({ context: "before a time of day, as in: Monday at 09:00" })`at`}
      </span>
      <Input
        nativeInput
        unstyled
        size="sm"
        type="time"
        className="inline-flex"
        aria-label={gt({ context: "time of day" })`Time`}
        autoFocus={props.autoFocus}
        value={props.time}
        onChange={(event) => {
          if (/^\d{2}:\d{2}$/.test(event.target.value)) props.onChange(event.target.value);
        }}
      />
      {props.onRemove ? (
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Remove the time`}
          onClick={props.onRemove}
        >
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

function DurationFields(props: {
  preset: AfterPreset;
  addTime: string;
  savedMinutes: number | undefined;
  unitDroppedTime: string | undefined;
  onUnitDroppedTime: (time: string | undefined) => void;
  onChange: (preset: AfterPreset) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { minutes, time } = props.preset;
  // The chosen unit stays put when the amount fits a larger one, so 24 hours stays in hours.
  const [chosenUnit, setChosenUnit] = useState(() => splitMinutes(minutes).unit);
  const unit =
    time !== undefined
      ? "days"
      : minutes % UNIT_MINUTES[chosenUnit] === 0
        ? chosenUnit
        : splitMinutes(minutes).unit;
  const amount = minutes / UNIT_MINUTES[unit];
  const saved = props.savedMinutes === undefined ? undefined : splitMinutes(props.savedMinutes);
  const amounts = amountChoices(unit, saved?.unit === unit ? [amount, saved.amount] : [amount]);
  // Adding or removing the time replaces the button just pressed. Focus moves to its
  // replacement, so the list does not read the lost focus as leaving it and re-sort.
  const [focusAfterToggle, setFocusAfterToggle] = useState(false);
  return (
    <>
      <Select
        value={String(amount)}
        items={Object.fromEntries(amounts.map((value) => [String(value), String(value)]))}
        onValueChange={(value) => {
          const next = Number(value);
          if (Number.isInteger(next) && next !== amount)
            props.onChange({ ...props.preset, minutes: next * UNIT_MINUTES[unit] });
        }}
      >
        <SelectTrigger variant="ghost" size="sm" aria-label={gt`Amount`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {amounts.map((value) => (
            <SelectItem hideIndicator key={value} value={String(value)}>
              {value}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Select
        value={unit}
        items={Object.fromEntries(
          (Object.keys(UNIT_LABELS) as DurationUnit[]).map((value) => [
            value,
            m(UNIT_LABELS[value]({ count: amount })),
          ]),
        )}
        onValueChange={(value) => {
          if (value !== "minutes" && value !== "hours" && value !== "days") return;
          setChosenUnit(value);
          setFocusAfterToggle(false);
          const next = Math.min(amount * UNIT_MINUTES[value], MAX_SNOOZE_PRESET_MINUTES);
          const restored = value === "days" ? (time ?? props.unitDroppedTime) : undefined;
          if (value !== "days" && time !== undefined) props.onUnitDroppedTime(time);
          props.onChange(
            restored === undefined
              ? { kind: "after", minutes: next }
              : { kind: "after", minutes: next, time: restored },
          );
        }}
      >
        <SelectTrigger variant="ghost" size="sm" aria-label={gt({ context: "unit of time" })`Unit`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {(Object.keys(UNIT_LABELS) as DurationUnit[]).map((value) => (
            <SelectItem hideIndicator key={value} value={value}>
              {m(UNIT_LABELS[value]({ count: amount }))}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {time !== undefined || unit === "days" ? (
        // The divider is this part's left border, pulled 1px out so the group's clipping hides it
        // when the part wraps to start a line. Its own clip keeps touch hit areas on its line, so a
        // tap on the unit above cannot reach the remove button.
        <div className="relative -ms-px flex self-stretch overflow-hidden border-s">
          {time !== undefined ? (
            <TimeOfDayField
              time={time}
              onChange={(next) => props.onChange({ ...props.preset, time: next })}
              onRemove={() => {
                setFocusAfterToggle(true);
                props.onUnitDroppedTime(undefined);
                props.onChange({ kind: "after", minutes });
              }}
              autoFocus={focusAfterToggle}
            />
          ) : (
            <Button
              variant="ghost-muted"
              size="xs"
              className="self-center"
              aria-label={gt`Add a time of day`}
              autoFocus={focusAfterToggle}
              onClick={() => {
                setFocusAfterToggle(true);
                props.onChange({ ...props.preset, time: props.addTime });
              }}
            >
              <PlusIcon />
              {gt({
                context: "adds a time of day to a duration in days, as in: In 3 days at 09:00",
              })`time`}
            </Button>
          )}
        </div>
      ) : null}
    </>
  );
}
