import type { WorklogDayHeaderDescriptor } from "@t3tools/client-runtime/state/worklog";
import type { DailyWorklogDurationSummary } from "@t3tools/shared/worklogGrouping.core";
import { useGT, useLocale } from "gt-react";
import { useId } from "react";

import { cn } from "~/lib/utils";

export function WorklogMonthGrid({
  days,
  dailySummaries,
  todayDayKey,
  onSelectDay,
}: {
  readonly days: ReadonlyArray<WorklogDayHeaderDescriptor>;
  readonly dailySummaries: ReadonlyArray<DailyWorklogDurationSummary>;
  readonly todayDayKey: string;
  readonly onSelectDay: (day: WorklogDayHeaderDescriptor) => void;
}) {
  const gt = useGT();
  const locale = useLocale() || "en-US";
  const summaryId = useId();
  const firstDay = days[0];
  if (!firstDay) return null;

  const weekdayFormatter = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const dateFormatter = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" });
  const numberFormatter = new Intl.NumberFormat(locale);
  const summariesByDay = new Map(dailySummaries.map((summary) => [summary.dayKey, summary]));
  const firstColumn = (firstDay.weekdayIndex + 6) % 7;

  return (
    <div className="grid shrink-0 grid-cols-7 gap-px overflow-hidden rounded-xl border border-border bg-border">
      {Array.from({ length: 7 }, (_, column) => {
        const date = Date.UTC(
          firstDay.year,
          firstDay.month - 1,
          firstDay.day - firstColumn + column,
        );
        return (
          <div
            key={date}
            aria-hidden="true"
            className="truncate bg-card px-1 py-2 text-center text-xs font-medium text-muted-foreground"
          >
            {weekdayFormatter.format(date)}
          </div>
        );
      })}
      {days.map((day, index) => {
        const summary = summariesByDay.get(day.dayKey);
        const isToday = day.dayKey === todayDayKey;
        const countId = `${summaryId}-${day.dayKey}`;
        const previews =
          summary?.slices.slice(0, 2).map((slice, index) => ({
            slice,
            titleId: `${countId}-${index}`,
          })) ?? [];
        return (
          <button
            key={day.dayKey}
            type="button"
            aria-label={dateFormatter.format(Date.UTC(day.year, day.month - 1, day.day))}
            aria-current={isToday ? "date" : undefined}
            aria-describedby={
              summary ? [countId, ...previews.map(({ titleId }) => titleId)].join(" ") : undefined
            }
            className="flex min-h-14 min-w-0 cursor-pointer flex-col items-start gap-1 bg-card p-1 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @min-[38rem]/worklog:min-h-24 @min-[38rem]/worklog:p-2"
            style={index === 0 ? { gridColumnStart: firstColumn + 1 } : undefined}
            onClick={() => onSelectDay(day)}
          >
            <span className="flex w-full flex-wrap items-center justify-between gap-x-1 tabular-nums">
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full text-sm font-medium",
                  isToday && "bg-primary text-primary-foreground",
                )}
              >
                {numberFormatter.format(day.day)}
              </span>
              {summary ? (
                <>
                  <span id={countId} className="sr-only">
                    {gt("{count, plural, one {{count} block} other {{count} blocks}}", {
                      count: summary.sliceCount,
                    })}
                  </span>
                  <span
                    aria-hidden="true"
                    className="max-w-full truncate rounded bg-secondary px-1 text-xs text-secondary-foreground"
                  >
                    {numberFormatter.format(summary.sliceCount)}
                  </span>
                </>
              ) : null}
            </span>
            {previews.map(({ slice, titleId }) => (
              <span
                key={slice.sliceId}
                id={titleId}
                aria-hidden="true"
                className="hidden w-full truncate rounded-sm bg-muted px-1.5 py-0.5 text-xs @min-[38rem]/worklog:block"
              >
                {slice.title}
              </span>
            ))}
          </button>
        );
      })}
    </div>
  );
}
