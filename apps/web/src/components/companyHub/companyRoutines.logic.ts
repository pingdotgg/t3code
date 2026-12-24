import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { m } from "~/t4/messages";

export interface CompanyRoutinePreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly title: string;
  /** Fixed-time so the work lands before the day starts. */
  readonly timeOfDay: string;
  /** 0 is Sunday. Omitted runs every day. */
  readonly weekdays?: ReadonlyArray<number>;
  readonly prompt: string;
}

/** Recurring founder work, created as ordinary scheduled tasks so one scheduler runs everything. */
export const COMPANY_ROUTINE_PRESETS: ReadonlyArray<CompanyRoutinePreset> = [
  {
    id: "morning-triage",
    label: msg("Morning triage"),
    description: msg("Inbox, follow-ups, and what needs you today"),
    title: msg("Morning triage"),
    timeOfDay: "08:00",
    weekdays: [1, 2, 3, 4, 5],
    prompt:
      "Triage the inbox for the accounts in company/CHANNELS.md and review the brain for anything waiting on us. Group what needs me, draft replies in our voice, and leave everything for my approval. Flag anything urgent or unanswered for more than a day.",
  },
  {
    id: "pipeline",
    label: msg("Follow up on pipeline"),
    description: msg("Nudge deals and candidates that went quiet"),
    title: msg("Follow up on pipeline"),
    timeOfDay: "09:00",
    weekdays: [1],
    prompt:
      "Review the deals, fundraising, and hiring collections. For each record whose next step is in the past, draft the follow-up and log it on the record with t3_brain_save. Give me a short list of what you did and what needs my decision.",
  },
  {
    id: "metrics",
    label: msg("Weekly metrics"),
    description: msg("Write this week's numbers to the brain"),
    title: msg("Weekly metrics"),
    timeOfDay: "08:00",
    weekdays: [1],
    prompt:
      "Pull this week's revenue, signups, and runway from Stripe and our analytics through the browser, then write company/METRICS.md with the numbers, the trend, and what changed since last week.",
  },
  {
    id: "investor-update",
    label: msg("Investor update"),
    description: msg("Draft the update from the week's numbers"),
    title: msg("Investor update"),
    timeOfDay: "15:00",
    weekdays: [5],
    prompt:
      "Draft this week's investor update from the numbers, wins, and asks in company/. Save it as company/updates/<week>.md, keep it under one page, and leave it for my approval.",
  },
  {
    id: "social",
    label: msg("Social posts"),
    description: msg("Draft next week's posts"),
    title: msg("Social posts"),
    timeOfDay: "10:00",
    weekdays: [4],
    prompt:
      "Draft next week's social posts for the channels in company/CHANNELS.md. Match our voice, give three options per post, and put them in the outbox for my approval.",
  },
  {
    id: "weekly-plan",
    label: msg("Weekly plan"),
    description: msg("Three priorities and who owns what"),
    title: msg("Weekly plan"),
    timeOfDay: "07:30",
    weekdays: [1],
    prompt:
      "It's Monday. Summarize where the company is from the brain and this week's numbers, then propose the three priorities for the week and who should own each. Keep it to one page.",
  },
];

const WEEKDAY_LABELS = [
  msg({ context: "weekday abbreviation" })`Sun`,
  msg({ context: "weekday abbreviation" })`Mon`,
  msg({ context: "weekday abbreviation" })`Tue`,
  msg({ context: "weekday abbreviation" })`Wed`,
  msg({ context: "weekday abbreviation" })`Thu`,
  msg({ context: "weekday abbreviation" })`Fri`,
  msg({ context: "weekday abbreviation" })`Sat`,
] as const;

export function routineScheduleLabel(
  schedule: ScheduledTaskSchedule,
  resolve: MessageResolver = m,
): string {
  if (schedule.type === "webhook") return resolve(msg("On webhook"));
  if (schedule.type === "interval") {
    const minutes = schedule.everyMs / 60_000;
    return Number.isInteger(minutes)
      ? resolve(msg`Every ${{ minutes }} min`)
      : resolve(msg`Every ${{ seconds: Math.round(schedule.everyMs / 1000) }} sec`);
  }
  if (schedule.type === "once") {
    return resolve(msg`Once, ${{ time: schedule.runAt }}`);
  }
  const weekdays = schedule.weekdays ?? [];
  const time = schedule.timeOfDay;
  if (weekdays.length === 0) return resolve(msg`Every day at ${{ time }}`);
  if (weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5)) {
    return resolve(msg`Weekdays at ${{ time }}`);
  }
  const days = weekdays
    .map((day) => {
      const label = WEEKDAY_LABELS[day];
      return label === undefined ? String(day) : resolve(label);
    })
    .join(", ");
  return resolve(msg`${{ days }} at ${{ time }}`);
}
