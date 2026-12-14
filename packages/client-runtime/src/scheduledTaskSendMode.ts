import { ScheduledTaskSendMode } from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const SCHEDULED_TASK_SEND_MODES = ScheduledTaskSendMode.literals;

export const SCHEDULED_TASK_SEND_MODE_COPY: Record<
  ScheduledTaskSendMode,
  { readonly label: string; readonly description: string }
> = {
  queue: {
    label: msg("Queue", { $context: "scheduled task delivery mode" }),
    description: msg("Waits for the current turn to finish, then starts a new turn."),
  },
  auto: {
    label: msg("Steer or start", { $context: "scheduled task delivery mode" }),
    description: msg(
      "Steers the current turn when it can take new input. Otherwise works like Queue, which starts a new turn when the thread is idle.",
    ),
  },
};
