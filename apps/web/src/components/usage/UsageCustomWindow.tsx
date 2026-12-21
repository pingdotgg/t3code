import { MAX_CUSTOM_USAGE_WINDOW_MS } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { PencilIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { TimePicker } from "../ui/time-picker";
import {
  cachedFormatter,
  customUsageBoundsError,
  formatUsageWindowBounds,
  localDay,
  localUsageInstant,
  localUsageTime,
  type CustomUsageBounds,
} from "@t3tools/client-runtime/state/usage-custom-window";

type Endpoint = "start" | "end";
interface DraftEndpoint {
  readonly day?: Date;
  readonly time: string;
  /** The saved instant, seconds included, until the endpoint is edited. */
  readonly saved?: Date;
}
type Draft = Readonly<Record<Endpoint, DraftEndpoint>>;

const EMPTY_ENDPOINT: DraftEndpoint = { time: "00:00" };
const NO_RECENT: readonly CustomUsageBounds[] = [];
const FIRST_MONTH = new Date(2000, 0, 1);
const ERROR_MESSAGES = {
  invalidTime: msg("Enter a valid local time."),
  future: msg("Dates and times must be at or before now."),
  order: msg("End must be after start."),
  duration: (days: number) => msg`Choose a window of at most ${{ days }} days.`,
};

function draftEndpoint(instant: string | undefined): DraftEndpoint {
  if (instant === undefined) return EMPTY_ENDPOINT;
  const day = new Date(instant);
  if (Number.isNaN(day.getTime())) return EMPTY_ENDPOINT;
  return { day, time: localUsageTime(day), saved: day };
}

function draftInstant({ day, time, saved }: DraftEndpoint) {
  return saved ?? (day && localUsageInstant(day, time));
}

export function UsageCustomWindow({
  bounds,
  recent = NO_RECENT,
  onSave,
}: {
  readonly bounds: CustomUsageBounds | undefined;
  /** Windows saved before, newest first. */
  readonly recent?: readonly CustomUsageBounds[] | undefined;
  readonly onSave: (bounds: CustomUsageBounds) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const label = gt`Custom`;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ start: EMPTY_ENDPOINT, end: EMPTY_ENDPOINT });
  const [editing, setEditing] = useState<Endpoint>("start");
  const [month, setMonth] = useState(() => new Date());
  const [now, setNow] = useState(() => new Date());
  const minute = useNowMinute();
  const [seenMinute, setSeenMinute] = useState(minute);
  if (minute !== seenMinute) {
    setSeenMinute(minute);
    setNow(() => new Date());
  }
  const initialFocus = useRef<HTMLButtonElement>(null);
  const startTimeRef = useRef<HTMLInputElement>(null);
  const endTimeRef = useRef<HTMLInputElement>(null);

  const start = draftInstant(draft.start);
  const end = draftInstant(draft.end);
  const nextBounds =
    start && end ? { sinceTime: start.toISOString(), untilTime: end.toISOString() } : undefined;
  const error =
    start === null || end === null
      ? "invalidTime"
      : nextBounds && customUsageBoundsError(nextBounds, now.getTime());
  const errorMessages = {
    invalidTime: m(ERROR_MESSAGES.invalidTime),
    future: m(ERROR_MESSAGES.future),
    order: m(ERROR_MESSAGES.order),
    duration: m(ERROR_MESSAGES.duration(MAX_CUSTOM_USAGE_WINDOW_MS / (24 * 60 * 60 * 1_000))),
  };
  const status = error
    ? errorMessages[error]
    : nextBounds
      ? gt`Local time`
      : editing === "start"
        ? gt`Choose a start date.`
        : gt`Choose an end date.`;

  function changeOpen(nextOpen: boolean) {
    if (nextOpen) {
      const today = new Date();
      const initial = bounds ?? recent[0];
      const start = draftEndpoint(initial?.sinceTime);
      const end = draftEndpoint(initial?.untilTime);
      setDraft({ start, end });
      setEditing("start");
      setMonth(start.day ?? today);
      setNow(today);
    }
    setOpen(nextOpen);
  }

  function selectDay(day: Date) {
    const targetRef = editing === "start" ? startTimeRef : endTimeRef;
    flushSync(() => {
      setNow(new Date());
      if (editing === "start") {
        setDraft({
          start: { day, time: draft.start.time },
          end:
            draft.end.day && localDay(draft.end.day) < localDay(day) ? EMPTY_ENDPOINT : draft.end,
        });
        setEditing("end");
      } else {
        setDraft({ ...draft, end: { day, time: draft.end.time } });
      }
    });
    targetRef.current?.focus();
  }

  function endNow() {
    const today = new Date();
    setDraft({ ...draft, end: { day: today, time: localUsageTime(today) } });
    setMonth(today);
    setNow(today);
  }

  const selected = draft.start.day ?? draft.end.day;
  // A clock moved back can leave a saved window in the future.
  const usableRecent = recent.filter((entry) => !customUsageBoundsError(entry, now.getTime()));
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        aria-label={label}
        aria-pressed={bounds !== undefined}
        data-pressed={bounds !== undefined ? "" : undefined}
        title={label}
        render={<Button variant="ghost" size="compact" />}
      >
        <span className="hidden @4xl/usage-header:inline">{label}</span>
        <PencilIcon aria-hidden className="@4xl/usage-header:hidden" />
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact" initialFocus={initialFocus}>
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle>{label}</PopoverTitle>
          <PopoverClose aria-label={gt`Close`} render={<Button size="icon-xs" variant="ghost" />}>
            <XIcon aria-hidden />
          </PopoverClose>
        </div>
        {open && usableRecent.length > 0 && (
          <RecentWindows
            bounds={bounds}
            recent={usableRecent}
            onSelect={(entry) => {
              const selectNow = new Date();
              setNow(selectNow);
              if (customUsageBoundsError(entry, selectNow.getTime())) return;
              onSave(entry);
              setOpen(false);
            }}
          />
        )}
        <div className="mt-2 grid grid-cols-2 gap-2">
          {(["start", "end"] as const).map((endpoint) => {
            const { day, time } = draft[endpoint];
            const dateLabel = day
              ? day.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" })
              : gt`Select date`;
            const instant = endpoint === "start" ? start : end;
            return (
              <div key={endpoint} className="grid min-w-0 gap-1">
                <Button
                  ref={endpoint === "start" ? initialFocus : undefined}
                  variant="outline"
                  size="sm-multiline"
                  aria-pressed={editing === endpoint}
                  data-pressed={editing === endpoint ? "" : undefined}
                  onClick={() => {
                    setEditing(endpoint);
                    if (day) setMonth(day);
                  }}
                >
                  <span className="flex min-w-0 flex-col">
                    <span>{endpoint === "start" ? gt`Start date` : gt`End date`}</span>
                    <span className="text-xs font-normal text-muted-foreground">{dateLabel}</span>
                  </span>
                </Button>
                <TimePicker
                  ref={endpoint === "start" ? startTimeRef : endTimeRef}
                  size="compact"
                  onNow={endpoint === "end" ? endNow : undefined}
                  aria-label={endpoint === "start" ? gt`Start time` : gt`End time`}
                  aria-invalid={instant === null || (instant !== undefined && instant > now)}
                  value={time}
                  disabled={day === undefined}
                  onChange={(next) => {
                    if (next !== time) setDraft({ ...draft, [endpoint]: { day, time: next } });
                    setNow(new Date());
                  }}
                />
              </div>
            );
          })}
        </div>
        <Calendar
          className="mx-auto mt-2"
          mode="range"
          captionLayout="dropdown"
          month={month}
          onMonthChange={setMonth}
          startMonth={FIRST_MONTH}
          endMonth={now}
          today={now}
          disabled={[
            { after: now },
            ...(editing === "end" && draft.start.day ? [{ before: draft.start.day }] : []),
          ]}
          selected={selected ? { from: selected, to: draft.end.day ?? selected } : undefined}
          onSelect={(_, day) => selectDay(day)}
          labels={{
            labelMonthDropdown: () => gt`Month`,
            labelYearDropdown: () => gt`Year`,
            labelPrevious: () => gt`Previous month`,
            labelNext: () => gt`Next month`,
            labelWeekday: (date) => cachedFormatter(locale, { weekday: "long" }).format(date),
            labelDayButton: (date, modifiers) => {
              const dateLabel = cachedFormatter(locale, { dateStyle: "full" }).format(date);
              const label = modifiers.today ? gt`Today, ${{ date: dateLabel }}` : dateLabel;
              return modifiers.selected ? gt`${{ label }}, selected` : label;
            },
          }}
        />
        <div className="mt-2 flex items-center gap-2 border-t border-border pt-2">
          {/* Every error holds its space: pressing Save commits a typed time, and a status that
              rewrapped then would move Save away from the click. */}
          <span className="me-auto grid min-w-0 items-center text-xs">
            {Object.values(errorMessages).map((message) => (
              <span key={message} aria-hidden className="invisible col-start-1 row-start-1">
                {message}
              </span>
            ))}
            <span
              role="status"
              className={cn(
                "col-start-1 row-start-1",
                error ? "text-destructive-foreground" : "text-muted-foreground",
              )}
            >
              {status}
            </span>
          </span>
          <PopoverClose render={<Button variant="ghost" size="sm" />}>
            <T>Cancel</T>
          </PopoverClose>
          <Button
            size="sm"
            // Not `disabled`: a typed time commits when focus leaves its field, and a disabled
            // button would swallow the click that does so.
            aria-disabled={!nextBounds || Boolean(error) || undefined}
            onClick={() => {
              if (!nextBounds) return;
              const saveNow = new Date();
              setNow(saveNow);
              if (customUsageBoundsError(nextBounds, saveNow.getTime())) return;
              onSave(nextBounds);
              setOpen(false);
            }}
          >
            <T>Save</T>
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function RecentWindows({
  bounds,
  recent,
  onSelect,
}: {
  readonly bounds: CustomUsageBounds | undefined;
  readonly recent: readonly CustomUsageBounds[];
  readonly onSelect: (bounds: CustomUsageBounds) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const hour12 = useClientSettings((settings) => resolveHour12(settings.timestampFormat));
  return (
    <div className="mt-2">
      <div className="text-xs text-muted-foreground">{gt`Recent windows`}</div>
      {recent.map((entry) => {
        const formatted = formatUsageWindowBounds(
          entry.sinceTime,
          entry.untilTime,
          undefined,
          hour12,
          locale,
        );
        const sameDay = localDay(new Date(entry.sinceTime)) === localDay(new Date(entry.untilTime));
        const end = sameDay
          ? cachedFormatter(
              locale === "en" ? "en-US" : locale,
              hour12
                ? { hour: "numeric", minute: "2-digit", hour12: true }
                : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
            ).format(new Date(entry.untilTime))
          : formatted.end;
        const range = `${formatted.start} – ${end}`;
        const active =
          bounds?.sinceTime === entry.sinceTime && bounds.untilTime === entry.untilTime;
        return (
          <Button
            key={`${entry.sinceTime}/${entry.untilTime}`}
            variant="ghost"
            size="micro"
            aria-pressed={active}
            data-pressed={active ? "" : undefined}
            className="w-full min-w-0 justify-start"
            onClick={() => onSelect(entry)}
          >
            <span className="min-w-0 truncate">{range}</span>
          </Button>
        );
      })}
    </div>
  );
}
