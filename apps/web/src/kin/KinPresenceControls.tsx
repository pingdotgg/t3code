import type { EnvironmentId } from "@t3tools/contracts";

import { formatWorkingTimerNow } from "../components/chat/TimelineWorkGroupRows.logic";
import { tickTextContent } from "../lib/tickTextContent";

/** Elapsed time since `createdAt` on the host's clock, ticking without re-rendering. */
export function KinWorkingTimer(props: {
  readonly createdAt: string;
  readonly environmentId: EnvironmentId;
}) {
  return (
    <span
      ref={tickTextContent(() => formatWorkingTimerNow(props.createdAt, props.environmentId), true)}
      className="tabular-nums"
    />
  );
}
