import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { formatDayShort, makeWindow } from "@t3tools/shared/usageFormat";
import { CalendarDaysIcon, ChevronDownIcon } from "lucide-react";
import { useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { weekStartsOn } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import { MenuShortcut } from "../ui/menu";
import { resolveShortcutCommand } from "../../keybindings";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { WINDOW_OPTIONS, windowOptionForDigit } from "./usageShortcuts";

/** A custom window of whole days, both ends included, as YYYY-MM-DD in the local zone. */
export interface UsageDayRange {
  readonly sinceDay: string;
  readonly untilDay: string;
}

/** Longest custom range, so the daily chart and breakdown stay readable. */
const MAX_RANGE_DAYS = 366;

function dayString(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function parseDay(day: string) {
  const [year = 1970, month = 1, dayOfMonth = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  return new Date(year, month - 1, dayOfMonth);
}

function daysBetween(since: Date, until: Date) {
  return Math.round((until.getTime() - since.getTime()) / 86_400_000) + 1;
}

/**
 * The usage window for a custom range. A single day reads hour by hour, like Past 24h; longer
 * ranges read day by day.
 */
export function makeRangeWindow(range: UsageDayRange, now = new Date()): UsageSummaryInput {
  const { timeZone } = makeWindow(1, now);
  const sinceDay = UsageDay.make(range.sinceDay);
  const untilDay = UsageDay.make(range.untilDay);
  if (range.sinceDay !== range.untilDay) return { sinceDay, untilDay, timeZone, resolution: "day" };
  const start = parseDay(range.sinceDay);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const untilMs = Math.min(end.getTime(), Math.floor(now.getTime() / 60_000) * 60_000);
  return {
    sinceDay,
    untilDay,
    timeZone,
    resolution: "hour",
    sinceTime: start.toISOString(),
    untilTime: new Date(untilMs).toISOString(),
  };
}

export function UsageDateRangePicker({
  presetDays,
  window,
  keybindings,
  onSelectPreset,
  onSelectRange,
}: {
  /** The preset in use, or null for a custom range. */
  readonly presetDays: number | null;
  readonly window: UsageSummaryInput;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSelectPreset: (days: number) => void;
  readonly onSelectRange: (range: UsageDayRange) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  // A first click sets the start and the next one applies the range, so nothing needs confirming.
  const [start, setStart] = useState<Date | null>(null);
  const [pointedDay, setPointedDay] = useState<Date | null>(null);
  const [pointedPreset, setPointedPreset] = useState<number | null>(null);
  // Read when the picker opens, so a page left open past midnight still offers today.
  const [today, setToday] = useState(() => new Date());
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const preset = WINDOW_OPTIONS.find((option) => option.days === presetDays);

  const formatRange = (since: string, until: string) =>
    since === until
      ? formatDayShort(since, locale)
      : gt`${{ start: formatDayShort(since, locale) }} – ${{ end: formatDayShort(until, locale) }}`;
  const rangeLabel = formatRange(window.sinceDay, window.untilDay);

  const rangeTo = (day: Date) =>
    start === null || day < start ? { from: day, to: start ?? day } : { from: start, to: day };
  const pointedWindow = pointedPreset === null ? window : makeWindow(pointedPreset, today);
  const pickingEnd = start !== null && pointedPreset === null;
  const shown = !pickingEnd
    ? { from: parseDay(pointedWindow.sinceDay), to: parseDay(pointedWindow.untilDay) }
    : rangeTo(pointedDay ?? start);
  const shownDays = daysBetween(shown.from, shown.to);
  const tooLong = pickingEnd && shownDays > MAX_RANGE_DAYS;

  const openPicker = (nextOpen: boolean) => {
    if (nextOpen) {
      setToday(new Date());
      setStart(null);
      setPointedDay(null);
      setPointedPreset(null);
    }
    setOpen(nextOpen);
  };
  const choosePreset = (days: number) => {
    onSelectPreset(days);
    setOpen(false);
  };
  const chooseDay = (day: Date) => {
    if (start === null) {
      setStart(day);
      setPointedDay(day);
      return;
    }
    const range = rangeTo(day);
    if (daysBetween(range.from, range.to) > MAX_RANGE_DAYS) return;
    onSelectRange({ sinceDay: dayString(range.from), untilDay: dayString(range.to) });
    setOpen(false);
  };

  const readout = (
    <div className="flex justify-between gap-0.5 px-2.5 pb-1.5 text-xs tabular-nums sm:flex-col">
      <span>{formatRange(dayString(shown.from), dayString(shown.to))}</span>
      <span className={tooLong ? "text-destructive-foreground" : "text-muted-foreground"}>
        {tooLong
          ? gt`Pick at most ${{ days: MAX_RANGE_DAYS }} days`
          : pickingEnd && shownDays === 1
            ? gt`Pick an end day`
            : shownDays === 1
              ? gt`1 day`
              : gt`${{ days: shownDays }} days`}
      </span>
    </div>
  );

  return (
    <Popover open={open} onOpenChange={openPicker}>
      <PopoverTrigger
        render={<Button variant="outline" />}
        aria-label={gt`Usage period: ${{ period: preset ? m(preset.label) : rangeLabel }}`}
        // On a narrow page the period takes the row's spare width, so the row matches the one above.
        className="min-w-0 flex-1 justify-start @xl/usage-page:flex-none"
      >
        <CalendarDaysIcon aria-hidden className="size-4" />
        <span className="truncate">{preset ? m(preset.label) : rangeLabel}</span>
        {preset ? (
          <span className="hidden truncate text-muted-foreground @5xl/usage-page:inline">
            {rangeLabel}
          </span>
        ) : null}
        <ChevronDownIcon aria-hidden className="ms-auto size-3 shrink-0 text-muted-foreground/70" />
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        padding="none"
        aria-label={gt`Choose usage period`}
        // The page's period shortcuts keep working while the picker has focus.
        onKeyDown={(event) => {
          const command = resolveShortcutCommand(event.nativeEvent, keybindings, {
            context: { usagePageOpen: true },
          });
          const option =
            WINDOW_OPTIONS.find((entry) => entry.command === command) ??
            windowOptionForDigit(event);
          if (!option) return;
          event.preventDefault();
          event.stopPropagation();
          choosePreset(option.days);
        }}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:gap-3">
          <div className="flex flex-col sm:w-40">
            <div
              role="group"
              aria-label={gt`Presets`}
              className="grid grid-cols-2 gap-0.5 sm:grid-cols-1"
            >
              {WINDOW_OPTIONS.map((option) => (
                <button
                  key={option.days}
                  type="button"
                  aria-pressed={option.days === presetDays}
                  onClick={() => choosePreset(option.days)}
                  onFocus={(event) => {
                    if (event.currentTarget.matches(":focus-visible"))
                      setPointedPreset(option.days);
                  }}
                  onBlur={() => setPointedPreset(null)}
                  onPointerEnter={() => setPointedPreset(option.days)}
                  onPointerLeave={() => setPointedPreset(null)}
                  className={cn(
                    "flex h-8 items-center justify-between gap-3 rounded-md px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    start === null && option.days === presetDays
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <span className="truncate">{m(option.label)}</span>
                  <MenuShortcut className="max-sm:hidden">{option.digit}</MenuShortcut>
                </button>
              ))}
            </div>
            <div aria-live="polite" className="mt-auto hidden sm:block">
              {readout}
            </div>
          </div>
          <Calendar
            mode="range"
            required
            // Every month takes six rows, so paging through them never resizes the panel.
            fixedWeeks
            showOutsideDays={false}
            className="mx-auto sm:[--cell-size:--spacing(8)]"
            selected={shown}
            onSelect={(_, day) => chooseDay(day)}
            onDayMouseEnter={setPointedDay}
            onDayFocus={setPointedDay}
            defaultMonth={parseDay(window.untilDay)}
            endMonth={todayStart}
            disabled={{ after: todayStart }}
            // Days still to come are left blank rather than struck through.
            hidden={{ after: todayStart }}
            {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
          />
          <div className="sm:hidden">{readout}</div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
