import { useEffect, useEffectEvent, useRef } from "react";

import { toastManager } from "../components/ui/toast";

/** Says that work running on the environment succeeded, if it was seen running here. */
export function useFinishedToast(
  { running, succeeded }: { readonly running: boolean; readonly succeeded: boolean },
  title: string,
): void {
  const wasRunning = useRef(false);
  const announce = useEffectEvent(() => {
    toastManager.add({ type: "success", title });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the environment ends the work, often after a step in another tab, so no handler here sees it finish
  useEffect(() => {
    if (wasRunning.current && !running && succeeded) announce();
    wasRunning.current = running;
  }, [running, succeeded]);
}
