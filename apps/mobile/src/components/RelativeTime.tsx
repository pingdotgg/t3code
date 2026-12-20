import {
  formatCompactRelativeTime,
  formatRelativeTimeLabel,
  msUntilRelativeTimeChange,
} from "@t3tools/client-runtime/relative-time";
import { useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";

// `phrase` reads "5m ago" inside a sentence; otherwise a compact "5m". A component, not an
// inline call, because the React Compiler caches inline calls on the timestamp alone.
export function RelativeTime(props: { timestamp: string; phrase?: boolean }) {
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
  const format = props.phrase ? formatRelativeTimeLabel : formatCompactRelativeTime;
  const getSnapshot = () => format(props.timestamp, Date.now(), messages);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
