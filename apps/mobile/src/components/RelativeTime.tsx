import {
  formatCompactRelativeTime,
  formatRelativeTimeSentence,
  msUntilRelativeTimeChange,
  type RelativeTimeSentence,
} from "@t3tools/client-runtime/relative-time";
import { useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";

// `sentence` wraps the time in one translated message ("asked 5m ago"); otherwise a compact
// "5m". A component because the React Compiler caches inline calls on the timestamp alone.
export function RelativeTime(props: { timestamp: string; sentence?: RelativeTimeSentence }) {
  const messages = useMessages();
  const subscribe = (onChange: () => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delayMs = msUntilRelativeTimeChange(props.timestamp);
      if (delayMs === null) return;
      timer = setTimeout(() => {
        onChange();
        schedule();
      }, delayMs);
    };
    schedule();
    return () => clearTimeout(timer);
  };
  const getSnapshot = () =>
    props.sentence
      ? formatRelativeTimeSentence(props.timestamp, props.sentence, messages)
      : formatCompactRelativeTime(props.timestamp, messages);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
