import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";

import type { KinScreenTarget } from "../kinScreenReads.ts";
import { kinWatchLogHeld } from "../kinWatches.ts";
import type { KinHookApp } from "./kinHookApp.ts";

const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

export function makeKinWatchHooks<R, ER>(app: KinHookApp<R, ER>) {
  /** One day's read of what Kin checked, kept on this device (`kinWatchLogHeld`); today by default. */
  function useKinWatchLog({ environmentId, orgId }: KinScreenTarget, day?: string) {
    const [timeZone] = useState(zone);
    const atom = app.kinClient.watchLog({
      environmentId,
      input: { orgId, timeZone, ...(day === undefined ? {} : { day }) },
    });
    const result = useAtomValue(atom);
    return {
      held: kinWatchLogHeld(`${environmentId}/${orgId}/${day ?? "today"}`, result),
      result,
      retry: () => app.registry.refresh(atom),
    };
  }

  return { useKinWatchLog };
}
