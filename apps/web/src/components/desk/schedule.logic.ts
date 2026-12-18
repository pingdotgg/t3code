export type DeskJob =
  | "slack"
  | "l3"
  | "telegram"
  | "github"
  | "meetings"
  | "daily-tasks"
  | "team-updates";

export type ScheduleSpan = {
  readonly from: string;
  readonly to: string;
};

const DUBLIN = "Europe/Dublin";

type Clock = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
};

const marksFor = (job: DeskJob): ReadonlyArray<readonly [number, number]> => {
  if (job === "meetings" || job === "daily-tasks") {
    return [
      [6, 0],
      [10, 0],
      [14, 0],
      [18, 0],
    ];
  }
  if (job === "team-updates") return [[9, 45]];
  const hours: Array<readonly [number, number]> = [];
  for (let hour = 6; hour <= 21; hour += 1) hours.push([hour, 0]);
  return hours;
};

const dublinClock = (instant: Date): Clock => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: DUBLIN,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
  };
};

const utcFromDublin = (year: number, month: number, day: number, hour: number, minute: number) => {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const shown = dublinClock(new Date(wall));
  const shownUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
  return new Date(wall - (shownUtc - wall));
};

const addDays = (clock: Clock, days: number): Clock => {
  const shifted = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: 0,
    minute: 0,
  };
};

const quiet = (clock: Clock) => clock.hour >= 22 || clock.hour < 6;

export const scheduleWake = (job: DeskJob, now: Date, lastCovered: Date): ScheduleSpan | null => {
  if (lastCovered.getTime() >= now.getTime()) return null;
  const nowClock = dublinClock(now);
  if (quiet(nowClock)) return null;

  const start = dublinClock(lastCovered);
  let due = false;
  for (let day = { ...start, hour: 0, minute: 0 }; ; day = addDays(day, 1)) {
    for (const [hour, minute] of marksFor(job)) {
      const mark = utcFromDublin(day.year, day.month, day.day, hour, minute);
      if (mark.getTime() > lastCovered.getTime() && mark.getTime() <= now.getTime()) due = true;
    }
    if (day.year === nowClock.year && day.month === nowClock.month && day.day === nowClock.day) {
      break;
    }
  }
  if (!due) return null;
  return { from: lastCovered.toISOString(), to: now.toISOString() };
};
