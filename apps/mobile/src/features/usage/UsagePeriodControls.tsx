import type { UsageSummaryInput } from "@t3tools/contracts";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { formatDateTimeShort, formatDayShort } from "@t3tools/shared/usageFormat";
import {
  usageCalendarDay,
  usageDateRange,
  type UsagePeriodSelection,
} from "@t3tools/shared/usagePeriods";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";

function Action({
  label,
  press,
  disabled = false,
}: {
  label: string;
  press: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      className="self-start rounded-lg bg-grouped-card px-3 py-2"
    >
      <Text className={disabled ? "text-foreground-muted" : "text-foreground"}>{label}</Text>
    </Pressable>
  );
}

export function UsagePeriodControls(props: {
  readonly period: UsagePeriodSelection;
  readonly window: UsageSummaryInput;
  readonly options: readonly { value: number; label: string; accessibilityLabel: string }[];
  readonly firstDay?: string | undefined;
  readonly selectPreset: (period: Exclude<UsagePeriodSelection, "custom">) => void;
  readonly selectRange: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const { window } = props;
  const label =
    window.resolution === "hour" && window.sinceTime && window.untilTime
      ? gt`${{ start: formatDateTimeShort(window.sinceTime, window.timeZone, false, locale) }} to ${{ end: formatDateTimeShort(window.untilTime, window.timeZone, false, locale) }}`
      : gt`${{ start: formatDayShort(window.sinceDay, locale) }} to ${{ end: formatDayShort(window.untilDay, locale) }}`;
  return (
    <View className="gap-2 border-y border-border py-2">
      <SegmentedControl
        options={props.options}
        selected={open ? "custom" : props.period}
        onSelect={(value) => {
          if (typeof value !== "number") return;
          setOpen(false);
          props.selectPreset(value);
        }}
        size="compact"
      />
      <View className="flex-row flex-wrap items-center gap-2">
        <Action
          label={gt`Last year`}
          press={() => {
            setOpen(false);
            props.selectPreset("year");
          }}
        />
        <Action
          label={gt`All time`}
          press={() => {
            setOpen(false);
            props.selectPreset("all");
          }}
        />
        <Action label={gt`Custom`} press={() => setOpen(!open)} />
        <Text className="text-xs text-foreground-muted">{label}</Text>
      </View>
      {open && (
        <UsageDateRange
          window={window}
          firstDay={props.firstDay}
          close={() => setOpen(false)}
          apply={(window) => {
            props.selectRange(window);
            setOpen(false);
          }}
        />
      )}
    </View>
  );
}

function UsageDateRange(props: {
  readonly window: UsageSummaryInput;
  readonly firstDay?: string | undefined;
  readonly close: () => void;
  readonly apply: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [dates, setDates] = useState({ from: props.window.sinceDay, until: props.window.untilDay });
  const [edge, setEdge] = useState<"from" | "until">("from");
  const [today] = useState(() => new Date());
  const range = usageDateRange(dates.from, dates.until, today);
  const all = props.firstDay && usageDateRange(props.firstDay, usageCalendarDay(today), today);
  return (
    <View className="gap-3 rounded-xl bg-grouped-card p-3">
      <SegmentedControl
        options={[
          { value: "from", label: gt`From` },
          { value: "until", label: gt`Until` },
        ]}
        selected={edge}
        onSelect={setEdge}
      />
      <Text accessibilityLiveRegion="polite">
        {gt`From ${{ start: formatDayShort(dates.from, locale) }} · Until ${{ end: formatDayShort(dates.until, locale) }}`}
      </Text>
      <DateTimePicker
        key={edge}
        value={new Date(dates[edge] + "T12:00:00")}
        mode="date"
        display="inline"
        presentation="inline"
        maximumDate={today}
        onValueChange={(_, date) => {
          const day = usageDateRange(
            usageCalendarDay(date),
            usageCalendarDay(date),
            today,
          )?.sinceDay;
          if (day) setDates((previous) => ({ ...previous, [edge]: day }));
        }}
      />
      <View className="flex-row flex-wrap gap-2">
        {all && <Action label={gt`All history`} press={() => props.apply(all)} />}
        <Action label={gt`Cancel`} press={props.close} />
        <Action
          label={gt`Apply`}
          disabled={!range}
          press={() => {
            if (range) props.apply(range);
          }}
        />
      </View>
    </View>
  );
}
