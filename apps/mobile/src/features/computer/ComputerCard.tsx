import { useAtomValue } from "@effect/atom-react";
import {
  selectComputerThreadCardState,
  type ThreadComputerApproval,
} from "@t3tools/client-runtime/state/computer";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerApprovalDecision, ComputerControlAction } from "@t3tools/contracts/computer";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import {
  computerEnvironment,
  useComputerSnapshot,
  useLinkedComputerApprovals,
} from "../../state/computer";
import { useAtomCommand } from "../../state/use-atom-command";

/** Above the composer when Computer Use is driving native apps or waiting for user approval. */
export function ComputerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const linkedApprovals = useLinkedComputerApprovals(environmentId, threadId);
  const canOperate = useAtomValue(computerEnvironment.control.permissionAtom(environmentId));
  const control = useAtomCommand(computerEnvironment.control);
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval);
  const [busyControl, setBusyControl] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const card = selectComputerThreadCardState(snapshot, threadId);
  const approvals = [
    ...card.threadApprovals.map((approval) => ({ environmentId, approval })),
    ...linkedApprovals,
  ];
  if (!canOperate || (!card.visible && approvals.length === 0)) return null;

  const userHoldsControl = card.humanHasControl || card.paused;
  const activeHere = card.active || card.paused;
  const needsUser = userHoldsControl || approvals.length > 0;

  const sendControl = async (action: ComputerControlAction) => {
    if (busyControl) return;
    setBusyControl(true);
    setErrorMessage(null);
    const result = await control({ environmentId, input: { action } });
    setBusyControl(false);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  const decide = async (request: ThreadComputerApproval, decision: ComputerApprovalDecision) => {
    if (resolvingId !== null) return;
    setResolvingId(request.approval.approvalId);
    setErrorMessage(null);
    const result = await resolveApproval({
      environmentId: request.environmentId,
      input: { approvalId: request.approval.approvalId, decision },
    });
    setResolvingId(null);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <View
      accessibilityRole="alert"
      className={cn(
        "mx-4 mb-2 gap-3 rounded-2xl border px-3.5 py-3",
        needsUser ? "border-warning-border bg-warning" : "border-border bg-card",
      )}
    >
      {approvals.map((request) => {
        const { approval } = request;
        const isResume = approval.kind === "resume";
        return (
          <View key={approval.approvalId} className="gap-2">
            <View>
              <Text
                className={cn(
                  "font-t3-medium text-sm",
                  needsUser ? "text-warning-foreground" : "text-foreground",
                )}
                numberOfLines={2}
              >
                {isResume
                  ? gt`Resume Computer Use?`
                  : gt`Allow computer access to ${{ app: approval.appName }}?`}
              </Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                {approval.actionSummary}
              </Text>
            </View>
            <View className="flex-row flex-wrap gap-2">
              <Button
                label={isResume ? gt`Resume` : gt`Allow`}
                size="compact"
                tone="primary"
                disabled={resolvingId !== null}
                onPress={() => void decide(request, isResume ? "allow-once" : "allow-thread")}
              />
              {!isResume ? (
                <Button
                  label={gt`Always`}
                  size="compact"
                  disabled={resolvingId !== null}
                  onPress={() => void decide(request, "allow-always")}
                />
              ) : null}
              <Button
                label={isResume ? gt`Keep paused` : gt`Deny`}
                size="compact"
                tone="danger"
                disabled={resolvingId !== null}
                onPress={() => void decide(request, "deny")}
              />
            </View>
          </View>
        );
      })}

      {activeHere ? (
        <View className="gap-2">
          <View>
            <Text
              className={cn(
                "font-t3-medium text-sm",
                needsUser ? "text-warning-foreground" : "text-foreground",
              )}
              numberOfLines={1}
            >
              {card.paused
                ? gt`Your turn on desktop`
                : card.humanHasControl
                  ? gt`You're in control`
                  : gt`Agent using computer`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
              {card.paused
                ? (card.handoffReason ?? gt`Paused for handoff.`)
                : (card.activeApp ?? gt`Desktop`)}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            {userHoldsControl ? (
              <Button
                label={gt`Hand back`}
                size="compact"
                tone="primary"
                disabled={busyControl}
                onPress={() => void sendControl("release")}
              />
            ) : (
              <Button
                label={gt`Take control`}
                size="compact"
                disabled={busyControl}
                onPress={() => void sendControl("take")}
              />
            )}
            <Button
              label={gt`Stop`}
              size="compact"
              tone="danger"
              disabled={busyControl}
              onPress={() => void sendControl("stop")}
            />
          </View>
        </View>
      ) : null}

      {errorMessage ? (
        <Text className="text-xs text-danger-foreground" numberOfLines={2}>
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}
