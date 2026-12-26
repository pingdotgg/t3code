import type { UsageDay } from "@t3tools/contracts/usage";
import {
  diffUsageDays,
  formatUsageDayInTimeZone,
  localDayStartMs,
  type UsageComparisonBaselineMode,
  type UsageComparisonPreset,
  type UsageComparisonTodayMode,
  type UsageComparisonWindowsResult,
  type UsageDayRange,
  type UsageMetricDelta,
} from "@t3tools/shared/usageCompare";
import { formatDateTimeShort, formatDayShort, formatPercent } from "@t3tools/shared/usageFormat";
import { formatDeltaPercent, formatDeltaPoints } from "@t3tools/shared/usageFormatCopy";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CalendarIcon,
  ClockIcon,
  GitCompareArrowsIcon,
  InfoIcon,
  MinusIcon,
  XIcon,
} from "lucide-react";
import { T, Var, msg, useGT, useLocale, useMessages } from "gt-react";

import type { ExcludedComparisonEnvironment } from "~/state/usage";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { weekStartsOn } from "~/timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

export type UsageComparePreset = "off" | UsageComparisonPreset;

const COMPARE_PRESET_OPTIONS = [
  { value: "off", label: msg("Off") },
  { value: "today", label: msg("Today vs Yesterday") },
  { value: "3d", label: msg("3 days") },
  { value: "7d", label: msg("7 days") },
  { value: "30d", label: msg("30 days") },
  { value: "90d", label: msg("90 days") },
  { value: "custom", label: msg("Custom") },
] as const satisfies readonly { readonly value: UsageComparePreset; readonly label: string }[];

function isUsageComparePreset(value: string | null | undefined): value is UsageComparePreset {
  return COMPARE_PRESET_OPTIONS.some((option) => option.value === value);
}

function isBaselineMode(value: string | null | undefined): value is UsageComparisonBaselineMode {
  return value === "previous" || value === "sameWeekdays" || value === "custom";
}

function usageDayToCalendarDate(day: UsageDay, timeZone: string): Date {
  // Noon in the target zone stays on the same calendar date across DST transitions.
  return new Date(localDayStartMs(day, timeZone) + 12 * 3_600_000);
}

function calendarDateToUsageDay(date: Date, timeZone: string): UsageDay {
  return formatUsageDayInTimeZone(date.getTime(), timeZone);
}

export interface UsageDeltaBadgeProps {
  readonly delta: UsageMetricDelta;
  readonly metricLabel?: string;
  readonly mode?: "total" | "dailyAvg";
  readonly compact?: boolean;
  readonly showNewBaselineHint?: boolean;
  readonly className?: string;
}

export function UsageDeltaBadge({
  delta,
  metricLabel,
  mode = "total",
  compact = false,
  showNewBaselineHint = false,
  className,
}: UsageDeltaBadgeProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  if (mode === "total" && delta.suppressRawTotalPct) {
    return null;
  }

  const state = delta.state;
  const effectivePct = mode === "dailyAvg" ? delta.dailyAvgPct : delta.pct;

  let text: string;
  if (state === "unavailable") {
    text = gt`Unavailable`;
  } else if (state === "unpriced") {
    text = gt`Unpriced`;
  } else if (delta.kind === "percent") {
    text = formatDeltaPoints(delta.pp, { state, locale });
  } else if (state === "new") {
    text = gt`New`;
  } else if (state === "zero") {
    text = formatDeltaPercent(0, { state: "zero", locale }, m);
  } else {
    text = formatDeltaPercent(effectivePct, { state, locale }, m);
  }

  let ariaLabel: string;
  if (state === "unavailable") {
    ariaLabel = metricLabel
      ? gt`${{ metric: metricLabel }}: comparison unavailable`
      : gt`Comparison unavailable`;
  } else if (state === "unpriced") {
    ariaLabel = metricLabel
      ? gt`${{ metric: metricLabel }}: unpriced, cost comparison unavailable`
      : gt`Unpriced: cost comparison unavailable`;
  } else if (state === "new") {
    ariaLabel = metricLabel
      ? gt`${{ metric: metricLabel }}: new activity compared to 0 baseline (N/A)`
      : gt`New activity compared to 0 baseline (N/A)`;
  } else if (state === "zero" || state === "flat") {
    ariaLabel = metricLabel
      ? gt`${{ metric: metricLabel }}: no change (${{ change: text }}) compared to baseline`
      : gt`No change (${{ change: text }}) compared to baseline`;
  } else if (state === "up") {
    ariaLabel =
      mode === "dailyAvg"
        ? gt`Daily average increased by ${{ change: text }} compared to baseline`
        : metricLabel
          ? gt`${{ metric: metricLabel }}: increased by ${{ change: text }} compared to baseline`
          : gt`Increased by ${{ change: text }} compared to baseline`;
  } else {
    ariaLabel =
      mode === "dailyAvg"
        ? gt`Daily average decreased by ${{ change: text }} compared to baseline`
        : metricLabel
          ? gt`${{ metric: metricLabel }}: decreased by ${{ change: text }} compared to baseline`
          : gt`Decreased by ${{ change: text }} compared to baseline`;
  }

  const badgeVariant =
    state === "unavailable"
      ? "secondary"
      : state === "unpriced"
        ? "warning"
        : state === "new"
          ? "info"
          : "outline";

  const Icon =
    state === "up" || state === "new" ? ArrowUpIcon : state === "down" ? ArrowDownIcon : MinusIcon;

  const badge = (
    <Badge
      variant={badgeVariant}
      size={compact ? "sm" : "default"}
      aria-label={ariaLabel}
      className={className}
    >
      <Icon aria-hidden />
      <span className={cn("tabular-nums", state === "unavailable" && "text-muted-foreground")}>
        {text}
      </span>
      {mode === "dailyAvg" && state !== "unavailable" && state !== "unpriced" ? (
        <span className="text-muted-foreground">{gt`/day`}</span>
      ) : null}
    </Badge>
  );

  if (state === "new" && showNewBaselineHint && !compact) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {badge}
        <span className="text-xs text-muted-foreground">{gt`N/A (0 baseline)`}</span>
      </span>
    );
  }

  return badge;
}

function DayRangePicker({
  label,
  ariaLabel,
  range,
  timeZone,
  maxDay,
  locale,
  onChange,
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly range: UsageDayRange;
  readonly timeZone: string;
  readonly maxDay: UsageDay;
  readonly locale: string | undefined;
  readonly onChange: (range: UsageDayRange) => void;
}) {
  const formattingLocale = useFormattingLocale();
  const selectedFrom = usageDayToCalendarDate(range.sinceDay, timeZone);
  const selectedTo = usageDayToCalendarDate(range.untilDay, timeZone);
  const maxDate = usageDayToCalendarDate(maxDay, timeZone);
  const summary =
    range.sinceDay === range.untilDay
      ? formatDayShort(range.sinceDay, locale)
      : `${formatDayShort(range.sinceDay, locale)} – ${formatDayShort(range.untilDay, locale)}`;

  return (
    <Popover>
      <PopoverTrigger
        render={<Button variant="outline" size="xs" className="min-w-0" />}
        aria-label={ariaLabel}
      >
        <CalendarIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="text-muted-foreground">{label}:</span>
        <span className="truncate text-foreground tabular-nums">{summary}</span>
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-auto" aria-label={ariaLabel}>
        <div className="flex flex-col gap-2">
          <Calendar
            mode="range"
            selected={{ from: selectedFrom, to: selectedTo }}
            defaultMonth={selectedFrom}
            timeZone={timeZone}
            disabled={{ after: maxDate }}
            {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
            onSelect={(next) => {
              if (!next?.from) return;
              const fromDay = calendarDateToUsageDay(next.from, timeZone);
              const toDay = next.to ? calendarDateToUsageDay(next.to, timeZone) : fromDay;
              onChange(
                fromDay <= toDay
                  ? { sinceDay: fromDay, untilDay: toDay }
                  : { sinceDay: toDay, untilDay: fromDay },
              );
            }}
          />
          <div className="flex items-center justify-between gap-2 border-t border-border/60 px-1 pt-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {formattingLocale
                ? `${formatDayShort(range.sinceDay, formattingLocale)} – ${formatDayShort(range.untilDay, formattingLocale)}`
                : summary}
            </span>
            <PopoverClose render={<Button size="xs" variant="secondary" />}>
              <T>Done</T>
            </PopoverClose>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function localizedDstDescription(dstNote: string, gt: ReturnType<typeof useGT>): string {
  if (dstNote.startsWith("Yesterday had fewer hours")) {
    return gt`Yesterday had fewer hours due to a daylight saving transition, so the baseline stops at midnight.`;
  }
  return gt`Window spans a daylight saving clock transition (23-hour or 25-hour day).`;
}

export interface UsageCompareBarProps {
  readonly preset: UsageComparePreset;
  readonly onPresetChange: (preset: UsageComparePreset) => void;
  readonly todayMode: UsageComparisonTodayMode;
  readonly onTodayModeChange: (mode: UsageComparisonTodayMode) => void;
  readonly completedDaysOnly: boolean;
  readonly onCompletedDaysOnlyChange: (completedOnly: boolean) => void;
  readonly customRange: UsageDayRange;
  readonly onCustomRangeChange: (range: UsageDayRange) => void;
  readonly baselineMode: UsageComparisonBaselineMode;
  readonly onBaselineModeChange: (mode: UsageComparisonBaselineMode) => void;
  readonly customBaseline: UsageDayRange | undefined;
  readonly onCustomBaselineChange: (range: UsageDayRange | undefined) => void;
  readonly windows: UsageComparisonWindowsResult | null;
  readonly metric: "cost" | "tokens";
  readonly todayDay: UsageDay;
  readonly fullYesterdayFormatted?: string | null;
  readonly fullYesterdayLoading?: boolean;
  readonly retentionDays: number | "unlimited";
  readonly excludedEnvironments: readonly ExcludedComparisonEnvironment[];
  readonly selectedEnvironmentCount: number;
  readonly comparableEnvironmentCount: number;
  readonly mixedUnpricedWarning: boolean;
  readonly unpricedShareA: number;
  readonly unpricedShareB: number;
  readonly baselineUnavailable: boolean;
  readonly hour12: boolean;
}

export function UsageCompareBar({
  preset,
  onPresetChange,
  todayMode,
  onTodayModeChange,
  completedDaysOnly,
  onCompletedDaysOnlyChange,
  customRange,
  onCustomRangeChange,
  baselineMode,
  onBaselineModeChange,
  customBaseline,
  onCustomBaselineChange,
  windows,
  metric,
  todayDay,
  fullYesterdayFormatted,
  fullYesterdayLoading = false,
  retentionDays,
  excludedEnvironments,
  selectedEnvironmentCount,
  comparableEnvironmentCount,
  mixedUnpricedWarning,
  unpricedShareA,
  unpricedShareB,
  baselineUnavailable,
  hour12,
}: UsageCompareBarProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const presetLabel = COMPARE_PRESET_OPTIONS.find((option) => option.value === preset)?.label;
  const isMultiDayPreset =
    preset === "3d" || preset === "7d" || preset === "30d" || preset === "90d";

  const effectiveBaselineRange: UsageDayRange =
    customBaseline ??
    (windows
      ? { sinceDay: windows.baseline.sinceDay, untilDay: windows.baseline.untilDay }
      : customRange);

  const baselineModeLabel =
    baselineMode === "sameWeekdays"
      ? windows && windows.spanDaysA <= 7
        ? gt`Same weekdays 1w earlier`
        : gt`Same weekdays`
      : baselineMode === "custom"
        ? gt`Custom baseline dates`
        : gt`Previous period`;

  const settledExcluded = excludedEnvironments.filter((env) => !env.isPending);
  const exceedsRetention =
    windows !== null &&
    retentionDays !== "unlimited" &&
    diffUsageDays(windows.baseline.sinceDay, todayDay) >= retentionDays;
  const earlyWindowMinutes =
    windows !== null &&
    preset === "today" &&
    todayMode === "elapsed" &&
    !windows.tooEarly &&
    windows.current.durationMs < 3_600_000
      ? Math.max(1, Math.floor(windows.current.durationMs / 60_000))
      : null;

  const formatPeriodBounds = (target: NonNullable<UsageCompareBarProps["windows"]>["current"]) =>
    target.resolution === "hour"
      ? `${formatDateTimeShort(new Date(target.sinceTimeMs).toISOString(), target.timeZone, hour12, locale)} – ${formatDateTimeShort(new Date(target.untilTimeMs).toISOString(), target.timeZone, hour12, locale)}`
      : target.sinceDay === target.untilDay
        ? formatDayShort(target.sinceDay, locale)
        : `${formatDayShort(target.sinceDay, locale)} – ${formatDayShort(target.untilDay, locale)}`;

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <GitCompareArrowsIcon className="size-3.5" aria-hidden />
          <T>Compare</T>
        </span>

        <Select
          value={preset}
          onValueChange={(value) => {
            if (isUsageComparePreset(value)) onPresetChange(value);
          }}
        >
          <SelectTrigger aria-label={gt`Comparison preset`} size="xs" className="w-auto min-w-32">
            <SelectValue>{presetLabel && m(presetLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {COMPARE_PRESET_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {preset === "today" ? (
          <>
            <ToggleGroup
              aria-label={gt`Today baseline mode`}
              variant="segmented"
              value={[todayMode]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "elapsed" || value === "full") onTodayModeChange(value);
              }}
            >
              <Toggle value="elapsed">{gt`Match elapsed time`}</Toggle>
              <Toggle value="full">{gt`Full yesterday`}</Toggle>
            </ToggleGroup>
            {todayMode === "elapsed" ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {fullYesterdayLoading ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span>{gt`Full yesterday:`}</span>
                    <Skeleton className="inline-block h-3.5 w-14 align-middle" />
                  </span>
                ) : fullYesterdayFormatted !== undefined && fullYesterdayFormatted !== null ? (
                  gt`Full yesterday: ${{ value: fullYesterdayFormatted }}`
                ) : null}
              </span>
            ) : null}
          </>
        ) : null}

        {isMultiDayPreset ? (
          <Toggle
            variant="outline"
            size="xs"
            pressed={completedDaysOnly}
            onPressedChange={(pressed) => onCompletedDaysOnlyChange(Boolean(pressed))}
          >
            {gt`Completed days only`}
          </Toggle>
        ) : null}

        {preset === "custom" && windows !== null ? (
          <>
            <DayRangePicker
              label={gt`Current`}
              ariaLabel={gt`Select current date range`}
              range={customRange}
              timeZone={windows.timeZone}
              maxDay={todayDay}
              locale={locale}
              onChange={onCustomRangeChange}
            />
            <Select
              value={baselineMode}
              onValueChange={(value) => {
                if (isBaselineMode(value)) {
                  onBaselineModeChange(value);
                  if (value === "custom" && customBaseline === undefined) {
                    onCustomBaselineChange({
                      sinceDay: windows.baseline.sinceDay,
                      untilDay: windows.baseline.untilDay,
                    });
                  }
                }
              }}
            >
              <SelectTrigger
                aria-label={gt`Baseline comparison mode`}
                size="xs"
                className="w-auto min-w-36"
              >
                <SelectValue>{baselineModeLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                <SelectItem value="previous">{gt`Previous period`}</SelectItem>
                <SelectItem value="sameWeekdays">
                  {windows.spanDaysA <= 7 ? gt`Same weekdays 1w earlier` : gt`Same weekdays`}
                </SelectItem>
                <SelectItem value="custom">{gt`Custom baseline dates`}</SelectItem>
              </SelectPopup>
            </Select>
            {baselineMode === "custom" ? (
              <DayRangePicker
                label={gt`Baseline`}
                ariaLabel={gt`Select custom baseline date range`}
                range={effectiveBaselineRange}
                timeZone={windows.timeZone}
                maxDay={todayDay}
                locale={locale}
                onChange={(nextRange) => onCustomBaselineChange(nextRange)}
              />
            ) : null}
          </>
        ) : null}

        {preset !== "off" && windows !== null ? (
          <Button
            variant="ghost-muted"
            size="xs"
            className="ms-auto"
            aria-label={gt`Turn off comparison`}
            onClick={() => onPresetChange("off")}
          >
            <XIcon aria-hidden />
            <T>Off</T>
          </Button>
        ) : null}
      </div>

      {preset !== "off" && windows !== null ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>
            {gt`${{ current: formatPeriodBounds(windows.current) }} vs ${{ baseline: formatPeriodBounds(windows.baseline) }}`}
          </span>
          {windows.todayInProgress ? (
            <Badge variant="secondary" size="sm">
              <T>Today in progress</T>
            </Badge>
          ) : null}
          {earlyWindowMinutes !== null ? (
            <Badge variant="warning" size="sm">
              {gt`Early window (${{ minutes: earlyWindowMinutes }}m elapsed)`}
            </Badge>
          ) : null}
          {preset === "3d" && !windows.isUnequalSpan ? (
            <span>{gt`3-day spans may compare different weekdays`}</span>
          ) : null}
          {settledExcluded.length > 0 && selectedEnvironmentCount > 0 ? (
            <span>
              {gt`${{ comparable: comparableEnvironmentCount }} of ${{ selected: selectedEnvironmentCount }} environments`}
            </span>
          ) : null}
        </div>
      ) : null}

      {preset !== "off" && windows !== null && windows.tooEarly ? (
        <Alert variant="info" size="compact">
          <ClockIcon aria-hidden />
          <AlertTitle>{gt`Day just started`}</AlertTitle>
          <AlertDescription>
            {gt`Less than 1 second has elapsed today. Comparison starts once today has measurable time.`}
          </AlertDescription>
        </Alert>
      ) : null}

      {preset !== "off" && windows !== null && windows.isUnequalSpan ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            {gt`Unequal spans: ${{ spanA: windows.spanDaysA }} days vs ${{ spanB: windows.spanDaysB }} days`}
          </AlertTitle>
          <AlertDescription>
            {gt`Period totals reflect different durations; raw-total percentage change is suppressed in favor of daily averages.`}
          </AlertDescription>
        </Alert>
      ) : null}

      {preset !== "off" && exceedsRetention ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            {gt`Baseline extends beyond ${{ days: retentionDays }}-day retention`}
          </AlertTitle>
          <AlertDescription>
            {gt`Deleted transcripts older than ${{ days: retentionDays }} days may be missing from the baseline window.`}
          </AlertDescription>
        </Alert>
      ) : null}

      {preset !== "off" && windows !== null && windows.dstNote !== null ? (
        <Alert variant="info" size="compact">
          <InfoIcon aria-hidden />
          <AlertTitle>{gt`Daylight saving clock transition`}</AlertTitle>
          <AlertDescription>{localizedDstDescription(windows.dstNote, gt)}</AlertDescription>
        </Alert>
      ) : null}

      {preset !== "off" && settledExcluded.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            {baselineUnavailable
              ? gt`Comparison baseline unavailable`
              : gt`Excluded from comparison (${{ environments: settledExcluded.map((env) => env.label).join(", ") }})`}
          </AlertTitle>
          <AlertDescription>
            {baselineUnavailable ? (
              gt`No selected environment could report both periods (${{ details: settledExcluded.map((env) => (env.reason ? `${env.label}: ${env.reason}` : env.label)).join("; ") }}).`
            ) : (
              <T>
                Comparing <Var>{comparableEnvironmentCount}</Var> of{" "}
                <Var>{selectedEnvironmentCount}</Var> environments healthy in both windows.
              </T>
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {preset !== "off" &&
      metric === "cost" &&
      (mixedUnpricedWarning || unpricedShareA > 0 || unpricedShareB > 0) ? (
        <Alert variant="warning" size="compact">
          <InfoIcon aria-hidden />
          <AlertTitle>{gt`Partial estimate: unpriced records`}</AlertTitle>
          <AlertDescription>
            {gt`Unpriced share: ${{ current: formatPercent(unpricedShareA, undefined, locale) }} current vs ${{ baseline: formatPercent(unpricedShareB, undefined, locale) }} baseline. Cost deltas exclude unpriced tokens.`}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
