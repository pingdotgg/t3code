import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  type DelegatedTaskEvidence,
  threadWorkText,
} from "@t3tools/client-runtime/state/delegated-task-evidence";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useVisibleSecondClock } from "./use-visible-second-clock";

export function ThreadWorkActivityLine({
  evidence,
  environmentId,
}: {
  readonly evidence: DelegatedTaskEvidence;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const progress = evidence.lastProgressAtMs ?? evidence.sinceMs;
  const minutes = useVisibleSecondClock(true, (now) =>
    Math.floor((toServerClock(environmentId, now) - progress) / 60_000),
  );
  return (
    <Text
      className={
        evidence.state === "quiet"
          ? "text-xs text-warning-foreground"
          : "text-xs text-foreground-muted"
      }
    >
      {threadWorkText(evidence, progress + minutes * 60_000, m)}
    </Text>
  );
}
