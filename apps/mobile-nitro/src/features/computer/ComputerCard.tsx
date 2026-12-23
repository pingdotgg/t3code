import { useAtomValue } from "@effect/atom-react";
import {
  selectComputerThreadCardState,
  type ThreadComputerApproval,
} from "@t3tools/client-runtime/state/computer";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerApprovalDecision, ComputerControlAction } from "@t3tools/contracts/computer";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  computerEnvironment,
  useComputerSnapshot,
  useLinkedComputerApprovals,
} from "../../state/computer.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

const ROW = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

/** Above the composer when Computer Use is active or waiting for user approval. */
export function ComputerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const theme = useTheme();
  const m = useMessages();
  const snapshot = useComputerSnapshot(environmentId);
  const linkedApprovals = useLinkedComputerApprovals(environmentId, threadId);
  const canOperate = useAtomValue(computerEnvironment.control.permissionAtom(environmentId));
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
    const result = await runAtomCommand(appAtomRegistry, computerEnvironment.control, {
      environmentId,
      input: { action },
    });
    setBusyControl(false);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  const decide = async (request: ThreadComputerApproval, decision: ComputerApprovalDecision) => {
    if (resolvingId !== null) return;
    setResolvingId(request.approval.approvalId);
    setErrorMessage(null);
    const result = await runAtomCommand(appAtomRegistry, computerEnvironment.resolveApproval, {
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
      layout={{ gap: 12, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: needsUser ? `${theme.warningForeground}40` : theme.border,
        cornerRadius: 12,
      }}
    >
      {approvals.map((request) => {
        const { approval } = request;
        const isResume = approval.kind === "resume";
        return (
          <View key={approval.approvalId} layout={{ gap: 8 }}>
            <Text
              fontSize={14}
              fontWeight="medium"
              color={needsUser ? theme.warningForeground : theme.foreground}
              numberOfLines={2}
            >
              {isResume
                ? m(msg`Resume Computer Use?`)
                : m(msg`Allow computer access to ${{ app: approval.appName }}?`)}
            </Text>
            <Text fontSize={12} color={theme.muted} numberOfLines={2}>
              {approval.actionSummary}
            </Text>
            <View layout={ROW}>
              <Button
                label={isResume ? m(msg("Resume")) : m(msg("Allow"))}
                compact
                tone="primary"
                disabled={resolvingId !== null}
                onPress={() => void decide(request, isResume ? "allow-once" : "allow-thread")}
              />
              {!isResume ? (
                <Button
                  label={m(msg("Always"))}
                  compact
                  disabled={resolvingId !== null}
                  onPress={() => void decide(request, "allow-always")}
                />
              ) : null}
              <Button
                label={isResume ? m(msg("Keep paused")) : m(msg("Deny"))}
                compact
                tone="danger"
                disabled={resolvingId !== null}
                onPress={() => void decide(request, "deny")}
              />
            </View>
          </View>
        );
      })}

      {activeHere ? (
        <View layout={{ gap: 8 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={needsUser ? theme.warningForeground : theme.foreground}
            numberOfLines={1}
          >
            {card.paused
              ? m(msg`Your turn on desktop`)
              : card.humanHasControl
                ? m(msg`You're in control`)
                : m(msg`Agent using computer`)}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={2}>
            {card.paused
              ? (card.handoffReason ?? m(msg`Paused for handoff.`))
              : (card.activeApp ?? m(msg`Desktop`))}
          </Text>
          <View layout={ROW}>
            {userHoldsControl ? (
              <Button
                label={m(msg("Hand back"))}
                compact
                tone="primary"
                disabled={busyControl}
                onPress={() => void sendControl("release")}
              />
            ) : (
              <Button
                label={m(msg("Take control"))}
                compact
                disabled={busyControl}
                onPress={() => void sendControl("take")}
              />
            )}
            <Button
              label={m(msg("Stop"))}
              compact
              tone="danger"
              disabled={busyControl}
              onPress={() => void sendControl("stop")}
            />
          </View>
        </View>
      ) : null}

      {errorMessage ? (
        <Text fontSize={12} color={theme.danger} numberOfLines={2}>
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}
