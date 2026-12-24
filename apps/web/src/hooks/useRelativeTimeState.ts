import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  formatRelativeElapsed,
  relativeTimeElapsedMs,
  type RelativeTimeParts,
} from "@t3tools/client-runtime/relative-time";

export type RelativeTimeState =
  | { status: "missing" }
  | { status: "invalid" }
  | ({ status: "relative" } & RelativeTimeParts);

export function useRelativeTimeState(isoDate: string | null): RelativeTimeState {
  const resolve = useMessages();
  const getSnapshot = () => (isoDate === null ? null : relativeTimeElapsedMs(isoDate));
  const elapsedMs = useSyncExternalStore(minuteTick.subscribe, getSnapshot, getSnapshot);

  if (isoDate === null) return { status: "missing" };
  if (elapsedMs === null) return { status: "invalid" };
  return { status: "relative", ...formatRelativeElapsed(elapsedMs, resolve) };
}
