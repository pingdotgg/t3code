import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  type DelegatedTaskEvidence,
  threadWorkText,
} from "@t3tools/client-runtime/state/delegated-task-evidence";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Text } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useTheme } from "../../ui/theme.ts";

export function ThreadWorkActivityLine({
  evidence,
  environmentId,
}: {
  readonly evidence: DelegatedTaskEvidence;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const progress = evidence.lastProgressAtMs ?? evidence.sinceMs;
  const minutes = useSecondClock(true, (now) =>
    Math.floor((toServerClock(environmentId, now) - progress) / 60_000),
  );
  return (
    <Text fontSize={12} color={evidence.state === "quiet" ? theme.warningForeground : theme.muted}>
      {threadWorkText(evidence, progress + minutes * 60_000, m)}
    </Text>
  );
}
