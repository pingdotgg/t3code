import { ScheduledTaskSendMode } from "@t3tools/contracts/scheduledTask";
import { msg, type Msg } from "gt-i18n";

export const SCHEDULED_TASK_SEND_MODES = ScheduledTaskSendMode.literals;

export const SCHEDULED_TASK_SEND_MODE_COPY: Record<
  ScheduledTaskSendMode,
  { readonly label: string | Msg; readonly description: string }
> = {
  queue: {
    label: msg({ context: "scheduled task delivery mode" })`Queue`,
    description: msg("Waits for the current turn to finish, then starts a new turn."),
  },
  auto: {
    label: msg({ context: "scheduled task delivery mode" })`Steer or start`,
    description: msg(
      "Steers the current turn when it can take new input. Otherwise works like Queue, which starts a new turn when the thread is idle.",
    ),
  },
};
