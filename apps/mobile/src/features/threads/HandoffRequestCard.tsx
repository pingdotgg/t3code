import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";

const TITLE = msg("Move this thread");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/**
 * An agent's ask to move its thread. Each machine that can take it is its own button, the
 * agent's suggestion first, so picking one is the answer; "Not now" declines.
 */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere" ? LOCK_SYMBOL : display.accepted ? "checkmark" : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {m(TITLE)} · {display.label}
      </Text>
    </View>
  );
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const gt = useGT();
  const { item } = props;
  const canMove = useCanMoveThreads(props.environmentId);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: props.environmentId,
      input: { threadId: item.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [busy, setBusy] = useState<EnvironmentId | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(
    scopedThreadKey(props.environmentId, item.threadId),
  );
  const options = targets.data?.options ?? [];
  const movable = options
    .filter((option) => option.reason === null)
    .sort(
      (left, right) =>
        Number(right.environmentId === item.environmentId) -
        Number(left.environmentId === item.environmentId),
    );
  const blocked = options.find((option) => option.reason !== null);

  const answer = async (
    key: EnvironmentId | "decline",
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(key);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setBusy(null);
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt("The thread could not be moved."));
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          <T>Move this thread to another machine?</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {outboxWaiting
            ? gt("A message is still waiting to send from this device. Send or discard it first.")
            : targets.data === null
              ? (targets.error ?? gt("Asking linked machines…"))
              : movable.length === 0
                ? (blocked?.reason ?? gt("This machine has no linked machines."))
                : gt(
                    "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                  )}
        </Text>
      </View>
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : !canMove ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </Text>
      ) : null}
      {movable.map((option, index) => (
        <Button
          key={option.environmentId}
          label={gt("Move to {machine}", { machine: option.label })}
          tone={index === 0 ? "primary" : "secondary"}
          fullWidth
          loading={busy === option.environmentId}
          disabled={busy !== null || outboxWaiting || !canMove}
          onPress={() =>
            void answer(option.environmentId, () =>
              start({
                environmentId: props.environmentId,
                input: {
                  threadId: item.threadId,
                  environmentId: option.environmentId,
                  turnItemId: item.id,
                },
              }),
            )
          }
        />
      ))}
      <Button
        label={gt("Not now")}
        tone="text"
        loading={busy === "decline"}
        disabled={busy !== null || !canMove}
        onPress={() =>
          void answer("decline", () =>
            cancel({
              environmentId: props.environmentId,
              input: { threadId: item.threadId, turnItemId: item.id },
            }),
          )
        }
      />
    </View>
  );
}
