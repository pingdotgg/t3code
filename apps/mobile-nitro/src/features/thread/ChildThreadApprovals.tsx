import { useAtomValue } from "@effect/atom-react";
import type {
  ChildThreadApproval,
  ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom, childThreadUserInputsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";

function ChildApproval(props: { readonly entry: ChildThreadApproval }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Approval from ${{ title: entry.title }}`)}
      </Text>
      <PendingApprovalCard
        threadRef={entry.thread}
        approval={entry.approval}
        canOperate={canOperate}
      />
    </View>
  );
}

function ChildUserInput(props: { readonly entry: ChildThreadUserInput }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Question from ${{ title: entry.title }}`)}
      </Text>
      <PendingUserInputCard
        threadRef={entry.thread}
        request={entry.userInput}
        canOperate={canOperate}
        onStop={null}
        composerShowsStop={false}
      />
    </View>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval and user-input requests from
 * child/subagent threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const userInputs = useAtomValue(childThreadUserInputsAtom(props.threadRef));
  const totalCount = approvals.length + userInputs.length;
  if (totalCount === 0) return null;
  if (totalCount === 1) {
    const onlyApproval = approvals[0];
    if (onlyApproval !== undefined) return <ChildApproval entry={onlyApproval} />;
    const onlyInput = userInputs[0];
    if (onlyInput !== undefined) return <ChildUserInput entry={onlyInput} />;
    return null;
  }
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 280 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>
        {approvals.map((entry) => (
          <ChildApproval
            key={`approval:${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
            entry={entry}
          />
        ))}
        {userInputs.map((entry) => (
          <ChildUserInput
            key={`input:${entry.thread.environmentId}:${entry.thread.threadId}:${entry.userInput.requestId}`}
            entry={entry}
          />
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
