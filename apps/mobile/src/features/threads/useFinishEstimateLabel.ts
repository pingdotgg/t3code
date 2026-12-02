import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveFinishEstimateDisplay } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { environmentThreadShells } from "../../state/threads";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/**
 * The working thread's expected finish, from its agent's own estimate: "done ~14:40", then
 * "running late" once that time has passed. Null while the agent has given none.
 */
export function useFinishEstimateLabel(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  nowMs: number,
): string | null {
  const gt = useGT();
  const formatTime = useMessageTimeFormatter();
  const estimate = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
    (shell) => shell?.runtime?.activityFinishEstimate ?? null,
  );
  const display = resolveFinishEstimateDisplay(
    { activityFinishEstimate: estimate },
    toServerClock(environmentId, nowMs),
  );
  if (display === null) return null;
  return display.overdue
    ? gt("running late", { $context: "a working agent passed its own expected finish time" })
    : gt("done ~{time}", {
        time: formatTime(display.expectedAt, nowMs),
        $context: "a working agent's expected finish time, e.g. done ~14:40",
      });
}
