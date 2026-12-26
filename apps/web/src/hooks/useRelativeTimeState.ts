import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  formatRelativeElapsed,
  relativeTimeElapsedMs,
  subscribeRelativeTime,
  type RelativeTimeParts,
} from "@t3tools/client-runtime/relative-time";

export type RelativeTimeState =
  | { status: "missing" }
  | { status: "invalid" }
  | ({ status: "relative" } & RelativeTimeParts);

export function useRelativeTimeState(isoDate: string | null): RelativeTimeState {
  const resolve = useMessages();
  const subscribe = (onChange: () => void) =>
    isoDate === null ? () => {} : subscribeRelativeTime(isoDate, onChange);
  const getSnapshot = () => (isoDate === null ? null : relativeTimeElapsedMs(isoDate));
  const elapsedMs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (isoDate === null) return { status: "missing" };
  if (elapsedMs === null) return { status: "invalid" };
  return { status: "relative", ...formatRelativeElapsed(elapsedMs, resolve) };
}
