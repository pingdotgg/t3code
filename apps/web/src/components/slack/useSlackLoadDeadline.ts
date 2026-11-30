import { useEffect, useState } from "react";

// Allows one full gateway call (the server's 25-second process timeout) plus margin.
export const SLACK_LOAD_DEADLINE_MS = 30_000;

export function useSlackLoadDeadline({
  waiting,
  refresh,
}: {
  readonly waiting: boolean;
  readonly refresh: () => void;
}): { readonly expired: boolean; readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [expiredAttempt, setExpiredAttempt] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the pending read's deadline on the browser clock
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setExpiredAttempt(attempt), SLACK_LOAD_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [waiting, attempt]);

  return {
    expired: waiting && expiredAttempt === attempt,
    retry: () => {
      refresh();
      setAttempt((current) => current + 1);
    },
  };
}
