import { useMessages } from "gt-react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { scheduledRelativeLabel } from "./scheduledTasksSettings.logic";

export function ScheduledRelativeLabel(props: { value: string | null }) {
  const messages = useMessages();
  const minute = Date.parse(`${useNowMinute()}:00.000Z`);
  // Relative minutes change at the task's second within each minute, not at :00.
  const offset = props.value ? Date.parse(props.value) % 60_000 : 0;
  const boundary = minute + offset;
  const label = scheduledRelativeLabel(props.value, minute, messages);
  const nextLabel = offset ? scheduledRelativeLabel(props.value, boundary, messages) : label;
  // Hours and days rarely change, so most labels need no timer of their own.
  const passed = useDeadlinePassed(nextLabel === label ? null : boundary);
  return passed ? nextLabel : label;
}
