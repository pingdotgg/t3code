import { useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { scheduledRelativeLabel } from "./scheduledTasksSettings.logic";

// Use the label's minute tick because the compiler caches render-time Date.now() on the timestamp.
export function ScheduledRelativeLabel(props: { value: string | null }) {
  const messages = useMessages();
  const nowMinute = useNowMinute(props.value !== null);
  return scheduledRelativeLabel(props.value, Date.parse(`${nowMinute}:00.000Z`), messages);
}
