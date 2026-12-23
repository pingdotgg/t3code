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
import { ScrollView, type ViewStyle } from "react-native";
import Animated, {
  type AnimatedStyle,
  useAnimatedStyle,
  useDerivedValue,
  type DerivedValue,
} from "react-native-reanimated";
import { AppText } from "../../components/ui/AppText";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PendingApprovalCard } from "./PendingApprovalCard";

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
      <Animated.View style={heightStyle} className="px-3.5 py-2">
        <PendingApprovalCard
          environmentId={entry.thread.environmentId}
          canOperateThread={canRespond}
          approval={entry.approval}
          heading={
            <AppText className="font-t3-bold text-sm text-foreground">
              <T>
                Approval from <Var>{entry.title}</Var>
              </T>
            </AppText>
          }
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
  // Half of a short screen leaves the request no room above its answers, so it gives up more.
  const height = useDerivedValue(() =>
    Math.min(maxHeight.value, 320, Math.max(220, maxHeight.value / 2)),
  );
  const listHeightStyle = useAnimatedStyle(() => ({ maxHeight: height.value }));
  // Two lines of the request need 180 at the largest text size. On a shorter list that only cuts
  // off the padding under the answers, and the list scrolls.
  const itemHeightStyle = useAnimatedStyle(() => ({ maxHeight: Math.max(180, height.value) }));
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
