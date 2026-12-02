import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useDeadlinePassed } from "../hooks/useDeadline";
import { useClientSettings } from "../hooks/useSettings";
import { environmentThreadShells } from "../state/threads";
import { formatShortTimestamp } from "../timestampFormat";

/**
 * " · done ~14:40" after a working thread's duration, from its agent's own estimate, then
 * " · running late" once that time has passed. Renders nothing while the agent has given none.
 */
export function FinishEstimate(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const expectedAt = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(props.environmentId, props.threadId),
    ),
    (shell) => shell?.runtime?.activityFinishEstimate?.expectedAt ?? null,
  );
  if (expectedAt === null) return null;
  return <FinishEstimateLabel environmentId={props.environmentId} expectedAt={expectedAt} />;
}

function FinishEstimateLabel(props: { environmentId: EnvironmentId; expectedAt: string }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expectedAtMs = Date.parse(props.expectedAt);
  // expectedAt is on the server's clock; the deadline timer runs on this device's.
  const offsetMs = toServerClock(props.environmentId, expectedAtMs) - expectedAtMs;
  const overdue = useDeadlinePassed(Number.isFinite(expectedAtMs) ? expectedAtMs - offsetMs : null);
  if (!Number.isFinite(expectedAtMs)) return null;
  const label = overdue
    ? gt("running late", { $context: "a working agent passed its own expected finish time" })
    : gt("done ~{time}", {
        time: formatShortTimestamp(
          new Date(expectedAtMs - offsetMs).toISOString(),
          timestampFormat,
        ),
        $context: "a working agent's expected finish time, e.g. done ~14:40",
      });
  return <span className="tabular-nums">{` · ${label}`}</span>;
}
