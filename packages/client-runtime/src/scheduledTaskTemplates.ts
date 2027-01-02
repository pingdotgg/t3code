import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg, type Msg } from "gt-i18n";

export interface ScheduledTaskTemplate {
  readonly id: "dependency-check" | "triage-issues" | "flaky-tests";
  /** Each client passes its own time formatter, so an example reads like a saved task. */
  readonly badge: (formatTime: (timeOfDay: string) => string) => string | Msg;
  readonly title: string;
  /** Shown translated; sent to the agent untranslated as the prompt. */
  readonly description: string;
  readonly schedule: Extract<ScheduledTask["schedule"], { type: "fixed_time" | "interval" }>;
}

/** Starting points offered while an environment has no tasks; each opens the editor prefilled. */
export const SCHEDULED_TASK_TEMPLATES: ReadonlyArray<ScheduledTaskTemplate> = [
  {
    id: "dependency-check",
    badge: (formatTime) => msg`Daily at ${{ time: formatTime("02:00") }}`,
    title: msg("Nightly dependency check"),
    description: msg("Update outdated dependencies and open a PR if tests pass."),
    schedule: { type: "fixed_time", timeOfDay: "02:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
  },
  {
    id: "triage-issues",
    badge: (formatTime) => msg`Weekdays at ${{ time: formatTime("09:30") }}`,
    title: msg("Triage new issues"),
    description: msg("Label and summarize issues opened since yesterday."),
    schedule: { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 2, 3, 4, 5] },
  },
  {
    id: "flaky-tests",
    badge: () => msg("Every 6 hours"),
    title: msg("Watch flaky tests"),
    description: msg("Rerun the flaky suite and report tests that failed twice."),
    schedule: { type: "interval", everyMs: 6 * 60 * 60_000 },
  },
];

export function scheduledTaskGateScriptExample(serverOs: ExecutionEnvironmentPlatformOs) {
  return serverOs === "windows"
    ? "git status --porcelain | findstr ."
    : 'test -n "$(git status --porcelain)"';
}
