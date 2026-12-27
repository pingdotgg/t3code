// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  calendarSelection,
  formatDayRange,
  MAX_RANGE_DAYS,
  selectUsageDay,
  usageCalendar,
  type UsageDayRange,
} from "@t3tools/client-runtime/state/usageRange";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const row = {
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
} as const;
const cellLayout = { height: 44, alignItems: "center", justifyContent: "center" } as const;
export function UsageDateRangePicker({
  range,
  custom,
  onSelect,
}: {
  readonly range: UsageDayRange;
  readonly custom: boolean;
  readonly onSelect: (range: UsageDayRange) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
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
  const label = selection
    ? m(msg("Cancel"))
    : custom
      ? formatDayRange(range, locale)
      : m(msg("Custom range"));
  return (
    <View
      layout={{ marginTop: 8, paddingHorizontal: 8 }}
      style={{ cornerRadius: 16, background: theme.groupedCard }}
    >
      <Pressable
        layout={cellLayout}
        onPress={() => setSelection(selection ? null : calendarSelection(range))}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.primary}>
          {label}
        </Text>
      </Pressable>
      {selection && calendar ? (
        <View layout={{ paddingBottom: 8 }}>
          <Text fontSize={13} textAlign="center" color={theme.secondary} numberOfLines={0}>
            {selection.start
              ? m(msg`Pick an end day (up to ${{ days: MAX_RANGE_DAYS }} days)`)
              : m(msg("Pick a start day"))}
          </Text>
          <View layout={row}>
            <Pressable
              accessibilityTitle={m(msg("Previous month"))}
              layout={{ ...cellLayout, width: 44 }}
              onPress={() => setSelection({ ...selection, month: calendar.previous })}
            >
              <Text fontSize={22} color={theme.primary}>
                ‹
              </Text>
            </Pressable>
            <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
              {calendar.label}
            </Text>
            <Pressable
              accessibilityTitle={m(msg("Next month"))}
              layout={{ ...cellLayout, width: 44 }}
              disabled={!calendar.next}
              onPress={() => calendar.next && setSelection({ ...selection, month: calendar.next })}
            >
              <Text fontSize={22} color={theme.primary}>
                {calendar.next ? "›" : ""}
              </Text>
            </Pressable>
          </View>
          <View layout={row}>
            {calendar.weekdays.map((day) => (
              <Text
                key={day}
                layout={{ flex: 1 }}
                textAlign="center"
                fontSize={12}
                color={theme.secondary}
              >
                {day}
              </Text>
            ))}
          </View>
          {calendar.weeks.map((week) => (
            <View key={week.find((cell) => cell !== null)?.day} layout={row}>
              {week.map((cell, column) =>
                cell ? (
                  <Pressable
                    key={cell.day}
                    accessibilityTitle={cell.label}
                    disabled={!cell.valid}
                    layout={{ ...cellLayout, flex: 1 }}
                    style={{
                      cornerRadius: 8,
                      background: selection.start === cell.day ? theme.subtle : theme.groupedCard,
                    }}
                    onPress={() => pick(cell.day)}
                  >
                    <Text fontSize={16} color={cell.valid ? theme.foreground : theme.tertiary}>
                      {String(cell.number)}
                    </Text>
                  </Pressable>
                ) : (
                  <View layout={{ flex: 1 }} key={calendar.weekdays[column]} />
                ),
              )}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
