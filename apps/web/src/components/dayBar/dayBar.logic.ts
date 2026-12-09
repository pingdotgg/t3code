import type { DesktopCalendarEvent } from "@t3tools/contracts";
import {
  ADO_WORKING_HOURS_END as WORK_END_HOUR,
  ADO_WORKING_HOURS_START as WORK_START_HOUR,
} from "@t3tools/shared/adoFreshness";

export interface WorkingDay {
  readonly start: number;
  readonly end: number;
  readonly weekend: boolean;
}

/** Today's working window (09:00–19:00 local unless set), and whether today is a Saturday or Sunday. */
export function workingDay(
  now: number,
  startHour: number = WORK_START_HOUR,
  endHour: number = WORK_END_HOUR,
): WorkingDay {
  const date = new Date(now);
  const at = (hour: number) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour).getTime();
  const weekday = date.getDay();
  return {
    start: at(startHour),
    end: at(Math.max(endHour, startHour + 1)),
    weekend: weekday === 0 || weekday === 6,
  };
}

/** How far through the working window a moment is, from 0 before it opens to 1 after it closes. */
export function dayFraction(day: WorkingDay, at: number): number {
  return Math.min(1, Math.max(0, (at - day.start) / (day.end - day.start)));
}

export type MeetingStatus = "past" | "current" | "upcoming";

export interface MeetingSegment {
  readonly event: DesktopCalendarEvent;
  /** Start and width as fractions of the working window, clamped to it. */
  readonly left: number;
  readonly width: number;
  /** The row the meeting sits in among those it overlaps, and how many rows they need. */
  readonly lane: number;
  readonly lanes: number;
  readonly status: MeetingStatus;
  /** Declined or called off: drawn as an outline and never offered as the next meeting. */
  readonly canceled: boolean;
}

/** Outlook and Teams keep a called-off meeting on the calendar with a "Canceled:" title. */
export function isCanceled(event: DesktopCalendarEvent): boolean {
  return /^\s*cancell?ed\s*:/i.test(event.title);
}

/** Each whole hour strictly inside the working window, as a fraction along it, for tick marks. */
export function hourTicks(day: WorkingDay): ReadonlyArray<number> {
  const span = day.end - day.start;
  const ticks: number[] = [];
  for (let at = day.start + 3_600_000; at < day.end; at += 3_600_000) {
    ticks.push((at - day.start) / span);
  }
  return ticks;
}

const statusAt = (event: DesktopCalendarEvent, now: number): MeetingStatus =>
  event.endMs <= now ? "past" : event.startMs <= now ? "current" : "upcoming";

/**
 * Today's timed meetings inside the working window as bar segments. Overlapping meetings share
 * the bar's height in rows: each takes the first row free at its start, and every meeting in a
 * run of overlaps gets the same row count, so meetings that overlap nothing fill the height.
 */
export function layoutMeetings(
  events: ReadonlyArray<DesktopCalendarEvent>,
  day: WorkingDay,
  now: number,
): ReadonlyArray<MeetingSegment> {
  const span = day.end - day.start;
  const shown = events
    .filter((event) => !event.allDay && event.endMs > day.start && event.startMs < day.end)
    .toSorted((left, right) => left.startMs - right.startMs || right.endMs - left.endMs);
  const placed: Array<Omit<MeetingSegment, "lanes"> & { cluster: number }> = [];
  const clusterLanes: number[] = [];
  let laneEnds: number[] = [];
  let clusterEnd = -Infinity;
  for (const event of shown) {
    if (event.startMs >= clusterEnd) {
      clusterLanes.push(0);
      laneEnds = [];
    }
    clusterEnd = Math.max(clusterEnd, event.endMs);
    let lane = laneEnds.findIndex((end) => end <= event.startMs);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = event.endMs;
    const cluster = clusterLanes.length - 1;
    clusterLanes[cluster] = Math.max(clusterLanes[cluster] ?? 0, lane + 1);
    const start = Math.max(event.startMs, day.start);
    const end = Math.min(event.endMs, day.end);
    placed.push({
      event,
      left: (start - day.start) / span,
      width: (end - start) / span,
      lane,
      status: statusAt(event, now),
      canceled: isCanceled(event),
      cluster,
    });
  }
  return placed.map(({ cluster, ...segment }) => ({
    ...segment,
    lanes: clusterLanes[cluster] ?? 1,
  }));
}

/** The next timed meeting, not canceled, starting after `now` and before the working day closes. */
export function nextMeeting(
  events: ReadonlyArray<DesktopCalendarEvent>,
  day: WorkingDay,
  now: number,
): DesktopCalendarEvent | null {
  return (
    events
      .filter(
        (event) =>
          !event.allDay && !isCanceled(event) && event.startMs > now && event.startMs < day.end,
      )
      .toSorted((left, right) => left.startMs - right.startMs)[0] ?? null
  );
}

/** The meeting in progress, not canceled; of several, the one that started last. */
export function currentMeeting(
  events: ReadonlyArray<DesktopCalendarEvent>,
  now: number,
): DesktopCalendarEvent | null {
  return (
    events
      .filter(
        (event) => !event.allDay && !isCanceled(event) && event.startMs <= now && event.endMs > now,
      )
      .toSorted((left, right) => right.startMs - left.startMs)[0] ?? null
  );
}

/** "3h 28m", "45m" or "2h"; never negative. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** "14:32", local 24-hour time. */
export function clockTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Distinct colours for a calendar that reports none, picked by its name so each keeps one. */
const MEETING_PALETTE = ["#3b82f6", "#a855f7", "#f59e0b", "#10b981", "#ef4444", "#06b6d4"] as const;

export function meetingColor(event: DesktopCalendarEvent): string {
  if (event.color !== undefined && /^#[\da-f]{6}$/i.test(event.color)) return event.color;
  let hash = 0;
  for (const char of event.calendar) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return MEETING_PALETTE[hash % MEETING_PALETTE.length] ?? MEETING_PALETTE[0];
}

/** A join link the bar may open: https only, so a calendar cannot hand it another scheme. */
export function joinUrl(event: DesktopCalendarEvent): string | null {
  if (event.url === undefined) return null;
  try {
    return new URL(event.url).protocol === "https:" ? event.url : null;
  } catch {
    return null;
  }
}

export interface MeetingFilter {
  /** Comma or newline separated: when set, only meetings whose title or calendar holds one show. */
  readonly showOnly: string;
  /** Comma or newline separated: a meeting whose title or calendar holds one is left out. */
  readonly hide: string;
  readonly hideCanceled: boolean;
}

function keywords(list: string): ReadonlyArray<string> {
  return list
    .split(/[,\n]/)
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 0);
}

/** The meetings the bar shows: keyword filters match the title or calendar name, case-insensitively. */
export function filterMeetings(
  events: ReadonlyArray<DesktopCalendarEvent>,
  filter: MeetingFilter,
): ReadonlyArray<DesktopCalendarEvent> {
  const only = keywords(filter.showOnly);
  const hide = keywords(filter.hide);
  if (only.length === 0 && hide.length === 0 && !filter.hideCanceled) return events;
  return events.filter((event) => {
    if (filter.hideCanceled && isCanceled(event)) return false;
    const text = `${event.title}\n${event.calendar}`.toLowerCase();
    if (hide.some((word) => text.includes(word))) return false;
    return only.length === 0 || only.some((word) => text.includes(word));
  });
}
