import { DateTimePicker } from "@expo/ui/community/datetime-picker";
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
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { NumberField } from "../../components/ui/NumberField";
import { useNowMinuteMs } from "../../lib/clock";
import { SettingsSection } from "./components/SettingsSection";

const DURATION_UNITS = Object.keys(SNOOZE_UNIT_MINUTES) as SnoozeDurationUnit[];
// The iOS field is a wheel listing every value, so long minute counts are reached in hours.
const MAX_WHEEL_AMOUNT = 240;

/** Edits the snooze menu's options, the mobile counterpart of web's Snooze options row. */
export function SnoozePresetsSection(props: {
  readonly presets: ReadonlyArray<SnoozePresetSetting>;
  readonly mixed: ReactNode;
  readonly footer: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (presets: ReadonlyArray<SnoozePresetSetting>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const now = new Date(useNowMinuteMs());
  const previews = snoozePresetPreviews(props.presets, now, undefined, m, locale);
  const replaceAt = (index: number, next: SnoozePresetSetting) =>
    props.onChange(props.presets.map((preset, at) => (at === index ? next : preset)));
  const atLimit = props.presets.length >= MAX_SNOOZE_PRESETS;
  const isDefault = sameSnoozePresets(props.presets, DEFAULT_SNOOZE_PRESETS);

  return (
    <SettingsSection
      title={gt`Snooze options`}
      trailing={props.mixed}
      footer={
        props.footer ?? gt`Choices in every snooze menu. Weekdays mean the next one after today.`
      }
    >
      {props.presets.map((preset, index) => {
        const preview = previews[index]!;
        return (
          <SnoozePresetRows
            // oxlint-disable-next-line react/no-array-index-key -- Rows are positional: an edit keeps its row, so the row's chosen unit survives it.
            key={index}
            index={index}
            preset={preset}
            preview={
              preview.kind === "menu"
                ? `${preview.label} · ${preview.when}`
                : preview.kind === "passed"
                  ? gt`Passed for today`
                  : preview.kind === "duplicate"
                    ? gt`Duplicate of an option above`
                    : gt`Same time as an option above`
            }
            disabled={props.disabled}
            onChange={(next) => replaceAt(index, next)}
            onRemove={() => props.onChange(props.presets.filter((_, at) => at !== index))}
          />
        );
      })}
      <View className={props.presets.length > 0 ? "border-t border-border-subtle" : undefined}>
        <ListActionRow
          icon="plus"
          label={gt`Add option`}
          {...(atLimit ? { description: gt`Up to ${{ count: MAX_SNOOZE_PRESETS }} options` } : {})}
          disabled={props.disabled || atLimit}
          onPress={() =>
            props.onChange([...props.presets, nextSnoozePresetCandidate(props.presets)])
          }
        />
      </View>
      {isDefault ? null : (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.uturn.backward"
            label={gt`Reset snooze options to default`}
            disabled={props.disabled}
            onPress={() => props.onChange(DEFAULT_SNOOZE_PRESETS)}
          />
        </View>
      )}
    </SettingsSection>
  );
}

function SnoozePresetRows(props: {
  readonly index: number;
  readonly preset: SnoozePresetSetting;
  readonly preview: string;
  readonly disabled: boolean;
  readonly onChange: (preset: SnoozePresetSetting) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { preset } = props;
  const when = snoozePresetWhen(preset);
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  return (
    <View className={props.index > 0 ? "border-t border-border-subtle" : undefined}>
      <View className="min-h-14 flex-row items-center gap-3 ps-4 pe-1 py-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="text-foreground">
            {gt`Option ${{ number: props.index + 1 }}`}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {props.preview}
          </Text>
        </View>
        <IconButton
          icon="xmark"
          accessibilityLabel={gt`Remove snooze option ${{ number: props.index + 1 }}`}
          disabled={props.disabled}
          onPress={props.onRemove}
        />
      </View>
      <MenuRow
        label={gt`When`}
        value={snoozePresetWhenLabel(when, m, locale)}
        disabled={props.disabled}
        actions={SNOOZE_PRESET_WHEN_VALUES.map((value) => ({
          id: value,
          title: snoozePresetWhenLabel(value, m, locale),
          state: value === when ? ("on" as const) : undefined,
        }))}
        onSelect={(value) => {
          const next = snoozePresetWithWhen(preset, value);
          if (next) props.onChange(next);
        }}
      />
      {preset.kind === "after" ? (
        <DurationRows
          minutes={preset.minutes}
          disabled={props.disabled}
          onChange={(minutes) => props.onChange({ ...preset, minutes })}
        />
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Time, ${{ time: preset.time }}`}
            accessibilityState={{ disabled: props.disabled }}
            disabled={props.disabled}
            onPress={() => setTimePickerOpen((open) => !open)}
            className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70 disabled:opacity-45"
          >
            <Text textRole="body" className="flex-1 text-foreground">
              {gt({ context: "time of day" })`Time`}
            </Text>
            <Text textRole="body" className="text-foreground-muted">
              {preset.time}
            </Text>
          </Pressable>
          {timePickerOpen && !props.disabled ? (
            <DateTimePicker
              value={timeValue(preset.time)}
              mode="time"
              display={Platform.OS === "ios" ? "spinner" : "default"}
              onDismiss={() => setTimePickerOpen(false)}
              onValueChange={(_, selected) => {
                if (Platform.OS === "android") setTimePickerOpen(false);
                const time = `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`;
                if (time !== preset.time) props.onChange({ ...preset, time });
              }}
            />
          ) : null}
        </>
      )}
    </View>
  );
}

function DurationRows(props: {
  readonly minutes: number;
  readonly disabled: boolean;
  readonly onChange: (minutes: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // The chosen unit stays put while stepping, so 59 → 60 minutes does not jump to hours.
  const [chosenUnit, setChosenUnit] = useState(() => splitSnoozeMinutes(props.minutes).unit);
  const unit =
    props.minutes % SNOOZE_UNIT_MINUTES[chosenUnit] === 0
      ? chosenUnit
      : splitSnoozeMinutes(props.minutes).unit;
  const amount = props.minutes / SNOOZE_UNIT_MINUTES[unit];
  const maxAmount = Math.min(
    MAX_WHEEL_AMOUNT,
    Math.floor(MAX_SNOOZE_PRESET_MINUTES / SNOOZE_UNIT_MINUTES[unit]),
  );
  return (
    <>
      <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-2">
        <Text textRole="body" className="flex-1 text-foreground">
          <T>Amount</T>
        </Text>
        <NumberField
          label={gt`Amount`}
          min={1}
          max={Math.max(maxAmount, amount)}
          value={amount}
          disabled={props.disabled}
          onValueChange={(next) => {
            if (next !== amount) props.onChange(next * SNOOZE_UNIT_MINUTES[unit]);
          }}
        />
      </View>
      <MenuRow
        label={gt({ context: "unit of time" })`Unit`}
        value={snoozeUnitLabel(unit, amount, m)}
        disabled={props.disabled}
        actions={DURATION_UNITS.map((value) => ({
          id: value,
          title: snoozeUnitLabel(value, amount, m),
          state: value === unit ? ("on" as const) : undefined,
        }))}
        onSelect={(value) => {
          const next = DURATION_UNITS.find((candidate) => candidate === value);
          if (next === undefined) return;
          setChosenUnit(next);
          props.onChange(Math.min(amount * SNOOZE_UNIT_MINUTES[next], MAX_SNOOZE_PRESET_MINUTES));
        }}
      />
    </>
  );
}

function MenuRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly state: "on" | undefined;
  }>;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const content = (
    <View
      className={
        props.disabled
          ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 opacity-45"
          : "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
      }
    >
      <Text textRole="body" className="flex-1 text-foreground">
        {props.label}
      </Text>
      <Text textRole="body" className="text-foreground-muted">
        {props.value}
      </Text>
      <SymbolView
        name="chevron.down"
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </View>
  );
  if (props.disabled) return content;
  return (
    <Menu
      actions={props.actions.map((action) => ({ ...action }))}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
        className="active:opacity-70"
      >
        {content}
      </Pressable>
    </Menu>
  );
}

function timeValue(time: string): Date {
  const date = new Date();
  date.setHours(Number(time.slice(0, 2)), Number(time.slice(3, 5)), 0, 0);
  return date;
}
