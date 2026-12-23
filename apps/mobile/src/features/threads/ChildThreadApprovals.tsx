import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { ScrollView, useWindowDimensions, type ViewStyle } from "react-native";
import Animated, {
  type AnimatedStyle,
  useAnimatedStyle,
  useDerivedValue,
  type DerivedValue,
} from "react-native-reanimated";
import { AppText } from "../../components/ui/AppText";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PendingApprovalCard } from "./PendingApprovalCard";

/** What an item spends besides text lines: its padding, gaps, border and a 48 answer row. */
const ITEM_FIXED_HEIGHT = 116;

function ChildApproval({
  entry,
  heightStyle,
}: {
  entry: ChildThreadApproval;
  heightStyle: AnimatedStyle<ViewStyle>;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Animated.View style={heightStyle} className="gap-2 px-3.5 py-2">
        <AppText numberOfLines={2} className="font-t3-bold text-sm text-foreground">
          <T>
            Approval from <Var>{entry.title}</Var>
          </T>
        </AppText>
        <PendingApprovalCard
          environmentId={entry.thread.environmentId}
          canOperateThread={canRespond}
          approval={entry.approval}
          heightCapped
          respondingApprovalId={responding ? entry.approval.requestId : null}
          onRespond={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </Animated.View>
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-3.5 pb-2 font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </>
  );
}

export function ChildThreadApprovals({
  threadRef,
  maxHeight,
}: {
  threadRef: ScopedThreadRef | null;
  maxHeight: DerivedValue<number>;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const { fontScale } = useWindowDimensions();
  // The title's two lines and two lines of the request.
  const minItemHeight =
    ITEM_FIXED_HEIGHT + 4 * useScaledTextRole("footnote").lineHeight * fontScale;
  // Below 220 the answers no longer fit under the title, so a short screen gives up more than half.
  const height = useDerivedValue(() =>
    Math.min(maxHeight.value, 320, Math.max(220, maxHeight.value / 2)),
  );
  const listHeightStyle = useAnimatedStyle(() => ({ maxHeight: height.value }));
  // An item too short to read its request grows past the list, which then scrolls to the answers.
  const itemHeightStyle = useAnimatedStyle(() => ({
    maxHeight: Math.max(minItemHeight, height.value),
  }));
  if (approvals.length === 0) return null;
  return (
    <Animated.View style={listHeightStyle} className="overflow-hidden">
      <ScrollView
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        alwaysBounceVertical={false}
        style={{ flexShrink: 1 }}
      >
        {approvals.map((entry) => (
          <ChildApproval
            key={JSON.stringify([
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.approval.requestId,
            ])}
            entry={entry}
            heightStyle={itemHeightStyle}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}
