import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  formatRelativeTimeSentence,
  type RelativeTimeSentence,
} from "@t3tools/client-runtime/relative-time";
import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { useRelativeTimeState } from "../hooks/useRelativeTimeState";

// Use a live clock because the compiler caches inline formatting on the timestamp.
export function RelativeTime(props: { timestamp: string }) {
  const relative = useRelativeTimeState(props.timestamp);
  if (relative.status !== "relative") return null;
  return relative.label;
}

/** `sentence` wraps the time in one translated message ("Updated 5m ago"). */
export function RelativeTimeInSentence(props: {
  timestamp: string;
  sentence: RelativeTimeSentence;
}) {
  const messages = useMessages();
  const read = () => formatRelativeTimeSentence(props.timestamp, props.sentence, messages);
  return useSyncExternalStore(minuteTick.subscribe, read, read);
}
