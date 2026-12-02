import { DAY_MS, HOUR_MS, MINUTE_MS } from "../durations.ts";

export const reminderLateNoteMs = 10 * MINUTE_MS;

export const GIVE_UP_MS = DAY_MS;

export const staleness = {
  task: { skipAfterMs: 2 * HOUR_MS, reason: "it was due too long ago to run now." },
} as const;
