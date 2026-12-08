import { useAtomValue } from "@effect/atom-react";
import {
  desktopApprovalFailureMessage,
  desktopApprovalLabel,
  desktopApprovalPrompt,
  desktopApprovalRequestDisplay,
  type DesktopApprovalRequestItem,
} from "@t3tools/client-runtime/desktop-approval-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopApprovalAnswer,
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { pipe } from "effect/Function";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

export function DesktopApprovalRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "desktop_approval_request") return null;
  const display = desktopApprovalRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingDesktopApprovalRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "approved"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {desktopApprovalLabel(item)} · {display.label}
      </Text>
    </View>
  );
}

function PendingDesktopApprovalRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DesktopApprovalRequestItem;
}) {
  const { item } = props;
  const m = useMessages();
  const gt = useGT();
  const answer = useAtomCommand(serverEnvironment.answerDesktopApprovalRequest, {
    label: "answer desktop approval request",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(
    serverEnvironment.answerDesktopApprovalRequest.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const send = async (reply: DesktopApprovalAnswer) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: reply,
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    pipe(
      squashAtomCommandFailure(result),
      (failure) => desktopApprovalFailureMessage(failure, m),
      setError,
    );
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          {desktopApprovalPrompt(item, m)}
        </Text>
        {item.summary.length > 0 ? (
          <Text className="font-sans text-xs text-foreground-muted">{item.summary}</Text>
        ) : null}
      </View>
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : !canAnswer ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>
            Only someone who can run agents on this machine can approve or decline desktop actions.
          </T>
        </Text>
      ) : null}
      <Button
        label={gt`Approve`}
        tone="primary"
        fullWidth
        disabled={submitting || !canAnswer}
        onPress={() => void send("approve")}
      />
      <Button
        label={gt`Decline`}
        tone="text"
        disabled={submitting || !canAnswer}
        onPress={() => void send("decline")}
      />
    </View>
  );
}
