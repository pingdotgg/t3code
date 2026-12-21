import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESET_MINUTES,
  MAX_SNOOZE_PRESETS,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import {
  nextSnoozePresetCandidate,
  sameSnoozePresets,
  SNOOZE_PRESET_WHEN_VALUES,
  SNOOZE_UNIT_MINUTES,
  snoozePresetPreviews,
  snoozePresetWhen,
  snoozePresetWhenLabel,
  snoozePresetWithWhen,
  snoozeUnitLabel,
  splitSnoozeMinutes,
  type SnoozeDurationUnit,
} from "@t3tools/client-runtime/state/snooze-preset-editor";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ActionRow } from "./controls.tsx";

const DURATION_UNITS = Object.keys(SNOOZE_UNIT_MINUTES) as SnoozeDurationUnit[];
const ROW_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
  minHeight: 48,
  paddingLeft: 18,
  paddingRight: 18,
} as const;

/** Edits the snooze menu's options, like apps/mobile's SnoozePresetsSection. */
export function SnoozePresetsSection(props: {
  readonly presets: ReadonlyArray<SnoozePresetSetting>;
  readonly mixed: boolean;
  readonly footer: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (presets: ReadonlyArray<SnoozePresetSetting>) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const now = new Date(useNowMinuteMs());
  const previews = snoozePresetPreviews(props.presets, now, undefined, m, locale);
  const replaceAt = (index: number, next: SnoozePresetSetting) =>
    props.onChange(props.presets.map((preset, at) => (at === index ? next : preset)));
  const atLimit = props.presets.length >= MAX_SNOOZE_PRESETS;
  const title = m(msg("Snooze options"));
  return (
    <GroupedSection
      title={props.mixed ? `${title} · ${m(msg("Mixed"))}` : title}
      footer={
        props.footer ??
        m(msg("Choices in every snooze menu. Weekdays mean the next one after today."))
      }
    >
      {props.presets.flatMap((preset, index) => {
        const preview = previews[index]!;
        return snoozePresetRows({
          index,
          preset,
          preview:
            preview.kind === "menu"
              ? `${preview.label} · ${preview.when}`
              : preview.kind === "passed"
                ? m(msg("Passed for today"))
                : preview.kind === "duplicate"
                  ? m(msg("Duplicate of an option above"))
                  : m(msg("Same time as an option above")),
          disabled: props.disabled,
          onChange: (next) => replaceAt(index, next),
          onRemove: () => props.onChange(props.presets.filter((_, at) => at !== index)),
        });
      })}
      <ActionRow
        icon="plus"
        title={
          atLimit ? m(msg`Up to ${{ count: MAX_SNOOZE_PRESETS }} options`) : m(msg("Add option"))
        }
        disabled={props.disabled || atLimit}
        onPress={() => props.onChange([...props.presets, nextSnoozePresetCandidate(props.presets)])}
      />
      {sameSnoozePresets(props.presets, DEFAULT_SNOOZE_PRESETS) ? null : (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset snooze options to default"))}
          disabled={props.disabled}
          onPress={() => props.onChange(DEFAULT_SNOOZE_PRESETS)}
        />
      )}
    </GroupedSection>
  );
}

// Plain rows rather than a wrapper, so the section draws a separator between each.
function snoozePresetRows(props: {
  readonly index: number;
  readonly preset: SnoozePresetSetting;
  readonly preview: string;
  readonly disabled: boolean;
  readonly onChange: (preset: SnoozePresetSetting) => void;
  readonly onRemove: () => void;
}) {
  const { preset, index } = props;
  return [
    <SnoozePresetHeader
      key={`${index}:header`}
      index={index}
      preview={props.preview}
      disabled={props.disabled}
      onRemove={props.onRemove}
    />,
    <SnoozePresetWhenRow
      key={`${index}:when`}
      preset={preset}
      disabled={props.disabled}
      onChange={props.onChange}
    />,
    preset.kind === "after" ? (
      <SnoozeDurationRow
        key={`${index}:duration`}
        minutes={preset.minutes}
        disabled={props.disabled}
        onChange={(minutes) => props.onChange({ ...preset, minutes })}
      />
    ) : (
      <SnoozeTimeRow
        key={`${index}:time`}
        time={preset.time}
        disabled={props.disabled}
        onChange={(time) => props.onChange({ ...preset, time })}
      />
    ),
  ];
}

function SnoozePresetHeader(props: {
  readonly index: number;
  readonly preview: string;
  readonly disabled: boolean;
  readonly onRemove: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ ...ROW_LAYOUT, minHeight: 56, paddingTop: 8, paddingBottom: 8 }}>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground}>
          {m(msg`Option ${{ number: props.index + 1 }}`)}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {props.preview}
        </Text>
      </View>
      <Pressable
        onPress={() => {
          if (!props.disabled) props.onRemove();
        }}
        layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
        style={{ opacity: props.disabled ? 0.4 : 1 }}
      >
        <Icon name="minus.circle" size={20} color={theme.danger} />
      </Pressable>
    </View>
  );
}

function MenuValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly items: ReadonlyArray<MenuItem>;
  readonly onSelect: (id: string) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={ROW_LAYOUT} style={{ opacity: props.disabled ? 0.5 : 1 }}>
      <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
        {props.label}
      </Text>
      <Text fontSize={15} color={theme.muted}>
        {props.value}
      </Text>
      <Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />
      {props.disabled ? null : (
        <MenuOverlay
          accessibilityTitle={props.label}
          items={props.items}
          onSelect={props.onSelect}
        />
      )}
    </View>
  );
}

function SnoozePresetWhenRow(props: {
  readonly preset: SnoozePresetSetting;
  readonly disabled: boolean;
  readonly onChange: (preset: SnoozePresetSetting) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const when = snoozePresetWhen(props.preset);
  return (
    <MenuValueRow
      label={m(msg("When"))}
      value={snoozePresetWhenLabel(when, m, locale)}
      disabled={props.disabled}
      items={SNOOZE_PRESET_WHEN_VALUES.map((value) => ({
        id: value,
        title: snoozePresetWhenLabel(value, m, locale),
        group: "",
        on: value === when,
      }))}
      onSelect={(value) => {
        const next = snoozePresetWithWhen(props.preset, value);
        if (next) props.onChange(next);
      }}
    />
  );
}

function SnoozeDurationRow(props: {
  readonly minutes: number;
  readonly disabled: boolean;
  readonly onChange: (minutes: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  // The chosen unit stays put while stepping, so 59 → 60 minutes does not jump to hours.
  const [chosenUnit, setChosenUnit] = useState(() => splitSnoozeMinutes(props.minutes).unit);
  const unit =
    props.minutes % SNOOZE_UNIT_MINUTES[chosenUnit] === 0
      ? chosenUnit
      : splitSnoozeMinutes(props.minutes).unit;
  const amount = props.minutes / SNOOZE_UNIT_MINUTES[unit];
  const maxAmount = Math.floor(MAX_SNOOZE_PRESET_MINUTES / SNOOZE_UNIT_MINUTES[unit]);
  const setAmount = (next: number) => {
    const clamped = Math.min(maxAmount, Math.max(1, Math.round(next)));
    if (clamped !== amount) props.onChange(clamped * SNOOZE_UNIT_MINUTES[unit]);
  };
  const canDecrease = !props.disabled && amount > 1;
  const canIncrease = !props.disabled && amount < maxAmount;
  const enterAmount = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: m(msg("Amount")),
      initialValue: String(amount),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) setAmount(parsed);
  };
  return (
    <View layout={ROW_LAYOUT}>
      <Pressable
        onPress={() => {
          if (canDecrease) setAmount(amount - 1);
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
      >
        <Icon name="minus" size={14} color={theme.foreground} />
      </Pressable>
      <Pressable
        onPress={() => void enterAmount()}
        layout={{
          minWidth: 56,
          height: 32,
          paddingLeft: 10,
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {String(amount)}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          if (canIncrease) setAmount(amount + 1);
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
      >
        <Icon name="plus" size={14} color={theme.foreground} />
      </Pressable>
      <View layout={{ flex: 1 }} />
      <Text fontSize={15} color={theme.muted}>
        {snoozeUnitLabel(unit, amount, m)}
      </Text>
      <Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />
      {props.disabled ? null : (
        <View layout={{ position: "absolute", top: 0, bottom: 0, right: 0, width: 120 }}>
          <MenuOverlay
            accessibilityTitle={m(msg({ context: "unit of time" })`Unit`)}
            items={DURATION_UNITS.map((value) => ({
              id: value,
              title: snoozeUnitLabel(value, amount, m),
              group: "",
              on: value === unit,
            }))}
            onSelect={(value) => {
              const next = DURATION_UNITS.find((candidate) => candidate === value);
              if (next === undefined) return;
              setChosenUnit(next);
              props.onChange(
                Math.min(amount * SNOOZE_UNIT_MINUTES[next], MAX_SNOOZE_PRESET_MINUTES),
              );
            }}
          />
        </View>
      )}
    </View>
  );
}

// Anchored with fixed-width groups and no nesting, so matching is linear in the input length.
const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;

function SnoozeTimeRow(props: {
  readonly time: string;
  readonly disabled: boolean;
  readonly onChange: (time: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const enterTime = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: m(msg({ context: "time of day" })`Time`),
      message: m(msg("24-hour time, like 08:30")),
      initialValue: props.time,
      confirmText: m(msg("Save")),
    });
    const match = raw === undefined ? null : TIME_PATTERN.exec(raw.trim());
    if (match === null) return;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) return;
    const time = `${String(hour).padStart(2, "0")}:${match[2]}`;
    if (time !== props.time) props.onChange(time);
  };
  return (
    <Pressable onPress={() => void enterTime()}>
      <View layout={ROW_LAYOUT} style={{ opacity: props.disabled ? 0.5 : 1 }}>
        <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
          {m(msg({ context: "time of day" })`Time`)}
        </Text>
        <Text fontSize={15} color={theme.muted}>
          {props.time}
        </Text>
        <Icon name="chevron.right" size={12} color={theme.chevron} />
      </View>
    </Pressable>
  );
}
