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
  const passed = useDeadlinePassed(offset ? boundary : null);
  return scheduledRelativeLabel(props.value, passed ? boundary : minute, messages);
}
