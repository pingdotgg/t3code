// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  calendarSelection,
  formatDayRange,
  MAX_RANGE_DAYS,
  selectUsageDay,
  usageCalendar,
  type UsageDayRange,
} from "@t3tools/client-runtime/state/usageRange";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";

export function UsageDateRangePicker({
  range,
  custom,
  onSelect,
}: {
  readonly range: UsageDayRange;
  readonly custom: boolean;
  readonly onSelect: (range: UsageDayRange) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [selection, setSelection] = useState<ReturnType<typeof calendarSelection> | null>(null);
  const calendar =
    selection && usageCalendar(selection.month, selection.start, selection.today, locale);
  const pick = (day: string) => {
    if (!selection) return;
    if (!selection.start) {
      setSelection({ ...selection, start: day });
      return;
    }
    onSelect(selectUsageDay(selection.start, day));
    setSelection(null);
  };
  const label = selection ? gt`Cancel` : custom ? formatDayRange(range, locale) : gt`Custom range`;
  return (
    <View className="rounded-2xl bg-grouped-card px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !!selection }}
        className="min-h-11 items-center justify-center"
        onPress={() => setSelection(selection ? null : calendarSelection(range))}
      >
        <Text className="text-base font-t3-medium text-primary">{label}</Text>
      </Pressable>
      {selection && calendar ? (
        <View className="pb-2">
          <Text className="text-center text-sm text-foreground-muted">
            {selection.start
              ? gt`Pick an end day (up to ${{ days: MAX_RANGE_DAYS }} days)`
              : gt`Pick a start day`}
          </Text>
          <View className="flex-row items-center justify-between">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Previous month`}
              className="size-11 items-center justify-center"
              onPress={() => setSelection({ ...selection, month: calendar.previous })}
            >
              <Text className="text-xl text-primary">‹</Text>
            </Pressable>
            <Text className="text-base font-t3-medium text-foreground">{calendar.label}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Next month`}
              className="size-11 items-center justify-center"
              disabled={!calendar.next}
              onPress={() => calendar.next && setSelection({ ...selection, month: calendar.next })}
            >
              <Text className="text-xl text-primary">{calendar.next ? "›" : ""}</Text>
            </Pressable>
          </View>
          <View className="flex-row">
            {calendar.weekdays.map((day) => (
              <Text key={day} className="flex-1 text-center text-xs text-foreground-muted">
                {day}
              </Text>
            ))}
          </View>
          {calendar.weeks.map((week) => (
            <View key={week.find((cell) => cell !== null)?.day} className="flex-row">
              {week.map((cell, column) =>
                cell ? (
                  <Pressable
                    key={cell.day}
                    accessibilityRole="button"
                    accessibilityLabel={cell.label}
                    accessibilityState={{
                      selected: selection.start === cell.day,
                      disabled: !cell.valid,
                    }}
                    disabled={!cell.valid}
                    className={
                      selection.start === cell.day
                        ? "h-11 flex-1 items-center justify-center rounded-lg bg-primary/20"
                        : "h-11 flex-1 items-center justify-center"
                    }
                    onPress={() => pick(cell.day)}
                  >
                    <Text
                      className={
                        cell.valid
                          ? "text-base text-foreground"
                          : "text-base text-foreground-muted opacity-40"
                      }
                    >
                      {cell.number}
                    </Text>
                  </Pressable>
                ) : (
                  <View className="flex-1" key={calendar.weekdays[column]} />
                ),
              )}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
