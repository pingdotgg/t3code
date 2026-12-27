import { useAtomValue } from "@effect/atom-react";
import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadHandoffEnvironment } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadHandoffForm } from "./ThreadHandoffForm";

const TITLE = msg("Move this thread");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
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
  const { environmentId, item } = props;
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const mayAnswer = useAtomValue(threadHandoffEnvironment.cancel.permissionAtom(environmentId));
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decline = async () => {
    setDeclining(true);
    setError(null);
    const result = await cancel({
      environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    });
    setDeclining(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Try again.`);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          <T>Move this thread to another machine?</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.`}
        </Text>
      </View>
      <ThreadHandoffForm
        threadRef={{ environmentId, threadId: item.threadId }}
        request={item}
        declining={declining}
      >
        {(busy) => (
          <>
            {error === null ? null : (
              <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
                {error}
              </Text>
            )}
            <Button
              label={gt`Not now`}
              tone="text"
              fullWidth
              loading={declining}
              disabled={busy || declining || !mayAnswer}
              onPress={() => void decline()}
            />
          </>
        )}
      </ThreadHandoffForm>
    </View>
  );
}
