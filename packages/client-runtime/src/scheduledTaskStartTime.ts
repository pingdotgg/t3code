import {
  MAX_START_TIME_INTERVAL_MS,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";

export type StartTimeDraft = {
  /** Local time an interval counts from, as HH:MM. Empty for none. */
  readonly startTime: string;
  /** The start time the form opened with, so a save can tell a cleared one from an unset one. */
  readonly savedStartTime: string;
};

export const EMPTY_START_TIME: StartTimeDraft = { startTime: "", savedStartTime: "" };

export function startTimeDraft(schedule: ScheduledTaskSchedule): StartTimeDraft {
  if (schedule.type !== "interval" || schedule.startTime === undefined) return EMPTY_START_TIME;
  // A time input shows nothing for an unpadded hour such as 9:05, which agents may save.
  const startTime = schedule.startTime.padStart(5, "0");
  return { startTime, savedStartTime: startTime };
}

/** Why the start time cannot be saved with this interval, or null when it can. */
export function startTimeError(startTime: string, everyMs: number) {
  if (startTime === "") return null;
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(startTime)) {
    return msg("Enter a time such as 09:00, or leave it blank.");
  }
  return everyMs > MAX_START_TIME_INTERVAL_MS
    ? msg("A start time works with intervals of up to 24 hours.")
    : null;
}

export function startTimeHint(startTime: string) {
  return startTime === ""
    ? msg("Without a start time, runs count from when you save the task.")
    : msg("Runs count from this time and start over there each day.");
}

/** The server keeps a stored start time that a save omits, so only a cleared one is sent as null. */
export function startTimeInput(draft: StartTimeDraft): { startTime?: string | null } {
  if (draft.startTime !== "") return { startTime: draft.startTime };
  return draft.savedStartTime === "" ? {} : { startTime: null };
}

export function intervalFromLabel(interval: string, time: string, zone: string | undefined) {
  const start = zone === undefined ? time : `${time} ${zone}`;
  return msg`${{ interval }} from ${{ start }}`;
}
