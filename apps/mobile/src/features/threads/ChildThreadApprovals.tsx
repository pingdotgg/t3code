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
import { ScrollView, View, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";
import { AppText } from "../../components/ui/AppText";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PendingApprovalCard } from "./PendingApprovalCard";

// Room for a card's heading, its warning and its answers, with a few lines of the request.
const CHILD_APPROVAL_HEIGHT = 220;

const SHRINKS: ViewStyle = { flexShrink: 1 };
// Each card of several fits the list whole, so its answers show without scrolling inside it.
const WHOLE_IN_LIST: ViewStyle = { maxHeight: CHILD_APPROVAL_HEIGHT };

function ChildApproval({ entry, style }: { entry: ChildThreadApproval; style: ViewStyle }) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <View className="mx-3.5 my-2 gap-2" style={style}>
      <AppText className="font-t3-bold text-sm text-foreground">
        <T>
          Approval from <Var>{entry.title}</Var>
        </T>
      </AppText>
      <PendingApprovalCard
        pinsAnswers
        environmentId={entry.thread.environmentId}
        canOperateThread={canRespond}
        approval={entry.approval}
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
              failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
            );
          }
          setResponding(false);
          return result;
        }}
      />
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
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
  // Half the room above the composer, but a whole card where there is room for one.
  const heightStyle = useAnimatedStyle(() => ({
    maxHeight: Math.min(
      320,
      Math.max(maxHeight.value / 2, Math.min(maxHeight.value, CHILD_APPROVAL_HEIGHT)),
    ),
  }));
  const [only, ...rest] = approvals;
  if (only === undefined) return null;
  const approvalKey = (entry: ChildThreadApproval) =>
    JSON.stringify([entry.thread.environmentId, entry.thread.threadId, entry.approval.requestId]);
  return (
    <Animated.View style={heightStyle} className="overflow-hidden">
      {rest.length === 0 ? (
        // One card is the list: it shrinks to the limit, and its request scrolls inside it.
        <ChildApproval key={approvalKey(only)} entry={only} style={SHRINKS} />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          style={{ flexShrink: 1 }}
        >
          {approvals.map((entry) => (
            <ChildApproval key={approvalKey(entry)} entry={entry} style={WHOLE_IN_LIST} />
          ))}
        </ScrollView>
      )}
    </Animated.View>
  );
}
