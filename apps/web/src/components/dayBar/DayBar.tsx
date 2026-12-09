import type { DesktopCalendarEvent, DesktopCalendarEvents } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { CSSProperties, MouseEvent } from "react";

import { useCalendarEvents } from "~/calendar/calendarEvents";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "~/components/ui/preview-card";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useClientSettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";

import {
  clockTime,
  currentMeeting,
  dayFraction,
  filterMeetings,
  formatDuration,
  hourTicks,
  joinUrl,
  layoutMeetings,
  meetingColor,
  nextMeeting,
  workingDay,
  type MeetingSegment,
} from "./dayBar.logic";

type Gt = ReturnType<typeof useGT>;

/** Why no meetings show, in one line for the bar's tooltip; null when the calendar was read. */
function accessNote(gt: Gt, access: DesktopCalendarEvents["access"]): string | null {
  switch (access) {
    case "granted":
      return null;
    case "notDetermined":
      return gt`Calendar access not granted yet: allow it when macOS asks`;
    case "unavailable":
      return gt`Calendar unavailable: meetings show in the Mac desktop app`;
    default:
      return gt`Calendar access off: enable in System Settings → Privacy & Security → Calendars`;
  }
}

function openJoin(event: MouseEvent<HTMLAnchorElement>, url: string) {
  const bridge = window.desktopBridge;
  if (!bridge) return;
  event.preventDefault();
  void bridge.openExternal(url);
}

/** Under this, the next meeting's countdown turns amber. */
const SOON_MS = 5 * 60_000;

/**
 * Today's working hours, 09:00–19:00, as a strip across the window's full width above the top bar: time gone in grey,
 * hour ticks, a now marker with the % done, and the Mac calendar's meetings (grey once over,
 * outlined when canceled). Hover or focus shows the current and next meeting and time left.
 */
export function DayBar() {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}Z`);
  const calendar = useCalendarEvents();
  const position = useClientSettings((settings) => settings.dayBarPosition);
  const startHour = useClientSettings((settings) => settings.dayBarWorkStartHour);
  const endHour = useClientSettings((settings) => settings.dayBarWorkEndHour);
  const showOnly = useClientSettings((settings) => settings.dayBarShowOnly);
  const hide = useClientSettings((settings) => settings.dayBarHide);
  const hideCanceled = useClientSettings((settings) => settings.dayBarHideCanceled);
  const showPercent = useClientSettings((settings) => settings.dayBarShowPercent);
  const vertical = position === "left" || position === "right";
  const side = { top: "bottom", bottom: "top", left: "right", right: "left" }[
    position === "hidden" ? "top" : position
  ] as "top" | "bottom" | "left" | "right";
  const events = filterMeetings(calendar.events, { showOnly, hide, hideCanceled });
  const day = workingDay(now, startHour, endHour);
  const fraction = dayFraction(day, now);
  const percent = Math.round(fraction * 100);
  // After hours the bar spans the day start to now: the working hours shrink to their share
  // of it and the time since closing fills the rest in red.
  const over = day.weekend || now <= day.end ? 0 : now - day.end;
  const view = over > 0 ? { ...day, end: now } : day;
  const extraPercent = Math.round((over / (day.end - day.start)) * 100);
  const workShare = over > 0 ? (day.end - day.start) / (now - day.start) : fraction;
  const segments = day.weekend ? [] : layoutMeetings(events, view, now);
  const next = day.weekend ? null : nextMeeting(events, day, now);
  const current = day.weekend ? null : currentMeeting(events, now);
  const ticks = day.weekend ? [] : hourTicks(view);
  const inDay = !day.weekend && now >= day.start && now < day.end;
  const time = clockTime(now);
  const note = accessNote(gt, calendar.access);

  const nextText =
    next === null
      ? null
      : gt`Next: ${{ title: next.title }} in ${{ duration: formatDuration(next.startMs - now) }}`;
  const nextSoon = next !== null && next.startMs - now <= SOON_MS;
  const currentText =
    current === null
      ? null
      : gt`Now: ${{ title: current.title }}, ${{ duration: formatDuration(current.endMs - now) }} left`;
  const leftText = day.weekend
    ? gt`Weekend`
    : now >= day.end
      ? gt`Working day over · ${{ duration: formatDuration(over) }} over (+${{ percent: extraPercent }}%)`
      : now < day.start
        ? gt`Starts at ${{ time: clockTime(day.start) }}`
        : gt`${{ percent }}% done · ${{ duration: formatDuration(day.end - now) }} left`;
  const valueText = day.weekend
    ? gt`${{ time }}, weekend`
    : [
        gt`${{ time }}, ${{ percent }}% of the working day`,
        ...(next === null
          ? []
          : [gt`next meeting ${{ title: next.title }} at ${{ at: clockTime(next.startMs) }}`]),
      ].join(", ");

  if (position === "hidden") return null;

  return (
    <div
      data-day-bar=""
      data-weekend={day.weekend ? "" : undefined}
      className={cn(
        "group/day relative shrink-0 [-webkit-app-region:no-drag]",
        vertical ? "h-full w-5" : "h-(--day-bar-height,1.25rem) w-full",
      )}
    >
      <SharedTooltipTrigger
        label={note ?? `${time} · ${leftText}`}
        side={side}
        render={
          <div
            role="progressbar"
            tabIndex={0}
            aria-label={gt`Working day`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={day.weekend ? undefined : percent}
            aria-valuetext={valueText}
            className={cn(
              "absolute inset-0 overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              day.weekend ? "bg-muted" : "bg-primary/45",
            )}
          />
        }
      >
        {day.weekend ? null : (
          <div
            aria-hidden
            data-day-bar-elapsed=""
            className={cn(
              "absolute bg-muted-foreground/60",
              vertical ? "inset-x-0 top-0" : "inset-y-0 left-0",
            )}
            style={vertical ? { height: `${workShare * 100}%` } : { width: `${workShare * 100}%` }}
          >
            {showPercent && (inDay || over > 0) ? (
              <span
                className={cn(
                  "absolute flex items-center text-3xs leading-none whitespace-nowrap tabular-nums text-foreground/70 group-hover/day:hidden group-has-focus-visible/day:hidden",
                  vertical
                    ? cn(
                        "inset-x-0 justify-center py-1 [writing-mode:vertical-rl]",
                        fraction < 0.06 ? "top-full" : "bottom-0",
                      )
                    : cn("inset-y-0 px-1", fraction < 0.06 ? "left-full" : "right-0"),
                )}
              >
                {percent}%
                {over > 0 ? <span className="ml-1 text-destructive">+{extraPercent}%</span> : null}
              </span>
            ) : null}
          </div>
        )}
        {over > 0 ? (
          <div
            aria-hidden
            data-day-bar-overtime=""
            className={cn(
              "absolute bg-destructive/70",
              vertical ? "inset-x-0 bottom-0" : "inset-y-0 right-0",
            )}
            style={
              vertical
                ? { height: `${(1 - workShare) * 100}%` }
                : { width: `${(1 - workShare) * 100}%` }
            }
          />
        ) : null}
        {ticks.map((tick) => (
          <div
            key={tick}
            aria-hidden
            className={cn(
              "absolute bg-background/60",
              vertical ? "inset-x-0 h-px" : "inset-y-0 w-px",
            )}
            style={vertical ? { top: `${tick * 100}%` } : { left: `${tick * 100}%` }}
          />
        ))}
      </SharedTooltipTrigger>
      {segments
        .toSorted((left, right) => Number(right.canceled) - Number(left.canceled))
        .map((segment) => (
          <MeetingMark
            key={`${segment.event.calendar}:${segment.event.startMs}:${segment.event.title}`}
            segment={segment}
            vertical={vertical}
            side={side}
          />
        ))}
      {day.weekend ? null : (
        <div
          aria-hidden
          data-day-bar-now=""
          className={cn(
            "pointer-events-none absolute",
            vertical ? "inset-x-0 h-0.5 -translate-y-1/2" : "inset-y-0 w-0.5 -translate-x-1/2",
            over > 0 ? "bg-destructive" : "bg-primary",
          )}
          style={
            vertical
              ? { top: `${(over > 0 ? 1 : fraction) * 100}%` }
              : { left: `${(over > 0 ? 1 : fraction) * 100}%` }
          }
        ></div>
      )}
      {vertical ? null : (
        <p
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-1 m-0 hidden items-center gap-2 rounded-sm bg-background/85 px-1.5 text-3xs leading-none text-muted-foreground group-hover/day:flex group-has-focus-visible/day:flex"
        >
          {note === null ? null : <span>{note}</span>}
          {currentText === null ? null : <span className="text-foreground">{currentText}</span>}
          {nextText === null ? null : (
            <span
              data-day-bar-next-soon={nextSoon ? "" : undefined}
              className={nextSoon ? "font-medium text-warning" : "text-foreground"}
            >
              {nextText}
            </span>
          )}
          <span className="tabular-nums">{leftText}</span>
        </p>
      )}
    </div>
  );
}

/** One meeting on the bar; hover or focus shows its details and, when it has one, a Join link. */
function MeetingMark({
  segment,
  vertical,
  side,
}: {
  readonly segment: MeetingSegment;
  readonly vertical: boolean;
  readonly side: "top" | "bottom" | "left" | "right";
}) {
  const gt = useGT();
  const { event, status, canceled } = segment;
  const url = joinUrl(event);
  const range = `${clockTime(event.startMs)}–${clockTime(event.endMs)}`;
  const label = gt`${{ title: event.title }}, ${{ range }}`;
  const color = meetingColor(event);
  const along = `${segment.left * 100}%`;
  const length = `max(3px, ${segment.width * 100}%)`;
  const across = `${(segment.lane / segment.lanes) * 100}%`;
  const thickness = `${100 / segment.lanes}%`;
  const style = {
    ...(vertical
      ? { top: along, height: length, left: across, width: thickness }
      : { left: along, width: length, top: across, height: thickness }),
    ...(canceled ? { borderColor: color } : { backgroundColor: color }),
  } satisfies CSSProperties;
  const mark = {
    "aria-label": label,
    "data-meeting-status": status,
    "data-meeting-canceled": canceled ? "" : undefined,
    style,
    className: cn(
      "absolute block rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      canceled && "border border-dashed opacity-60",
      !canceled && status === "past" && "opacity-40 grayscale",
      !canceled &&
        status === "current" &&
        "z-10 ring-1 ring-inset ring-foreground/80 brightness-110",
    ),
  };
  return (
    <PreviewCard>
      <PreviewCardTrigger
        delay={150}
        render={
          url === null ? (
            <button type="button" {...mark} />
          ) : (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              onClick={(click) => openJoin(click, url)}
              {...mark}
            />
          )
        }
      />
      <PreviewCardPopup side={side} className="max-w-72">
        <div className="flex flex-col gap-1 p-3 text-xs">
          <MeetingDetails
            event={event}
            range={range}
            url={url}
            current={status === "current"}
            canceled={canceled}
          />
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}

function MeetingDetails(props: {
  readonly event: DesktopCalendarEvent;
  readonly range: string;
  readonly url: string | null;
  readonly current: boolean;
  readonly canceled: boolean;
}) {
  const gt = useGT();
  return (
    <>
      <span
        className={cn(
          "font-medium text-foreground",
          props.canceled && "text-muted-foreground line-through",
        )}
      >
        {props.event.title}
      </span>
      <span className="tabular-nums text-muted-foreground">
        {props.range}
        {props.current ? ` · ${gt`now`}` : null}
      </span>
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <span
          aria-hidden
          className="size-2 rounded-full"
          style={{ backgroundColor: meetingColor(props.event) }}
        />
        {props.event.calendar}
      </span>
      {props.url === null || props.canceled ? null : (
        <a
          href={props.url}
          target="_blank"
          rel="noreferrer"
          onClick={(click) => openJoin(click, props.url ?? "")}
          className="mt-1 self-start rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90"
        >
          {gt`Join`}
        </a>
      )}
    </>
  );
}
