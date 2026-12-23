import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  type DelegatedTaskEvidence,
  threadWorkText,
} from "@t3tools/client-runtime/state/delegated-task-evidence";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";
import { tickTextContent } from "~/lib/tickTextContent";

export function ThreadWorkActivityLine({
  evidence,
  environmentId,
}: {
  readonly evidence: DelegatedTaskEvidence;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  return (
    <span
      className={
        evidence.state === "quiet"
          ? "block text-xs tabular-nums text-warning-foreground"
          : "block text-xs tabular-nums text-muted-foreground"
      }
      ref={tickTextContent(
        (nowMs) => threadWorkText(evidence, toServerClock(environmentId, nowMs), m),
        true,
      )}
    />
  );
}
