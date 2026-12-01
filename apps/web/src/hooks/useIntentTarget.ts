import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

const INTENT_DELAY_MS = 150;

export function useIntentTarget<Target>(isListed: (target: Target) => boolean) {
  const [target, setTarget] = useState<Target | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending intent timer when the hook unmounts
  useEffect(() => () => clearTimeout(timer.current), []);
  // A removed row fires no leave event.
  const listed = target !== null && isListed(target);
  if (target !== null && !listed) setTarget(null);
  const setIntent = useStableCallback((next: Target | null) => {
    clearTimeout(timer.current);
    if (next === null) {
      setTarget(null);
      return;
    }
    timer.current = setTimeout(() => setTarget(next), INTENT_DELAY_MS);
  });
  return [listed ? target : null, setIntent] as const;
}
