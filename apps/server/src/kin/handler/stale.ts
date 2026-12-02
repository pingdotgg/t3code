import { DAY_MS, HOUR_MS, MINUTE_MS } from "../durations.ts";

export const reminderLateNoteMs = 10 * MINUTE_MS;

export const staleness = {
  reminder: { giveUpAfterFailureMs: DAY_MS },
  task: { skipAfterMs: 2 * HOUR_MS, reason: "it was due too long ago to run now." },
} as const;
