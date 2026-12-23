import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingApprovalCard, useRequestCardMaxHeight } from "./RequestCards.tsx";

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

// apps/mobile's cap on a request card: one approval with all its answers fits.
const MAX_LIST_HEIGHT = 560;

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: {
  readonly threadRef: ScopedThreadRef;
  /** The thread's own request card is open and needs room too. */
  readonly besideOwnRequest: boolean;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  if (approvals.length === 0) return null;
  if (approvals.length === 1) {
    const only = approvals[0]!;
    return <ChildApproval entry={only} />;
  }
  return <ChildApprovalList approvals={approvals} besideOwnRequest={props.besideOwnRequest} />;
}

function ChildApprovalList(props: {
  readonly approvals: ReadonlyArray<ChildThreadApproval>;
  readonly besideOwnRequest: boolean;
}) {
  const room = useRequestCardMaxHeight();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{
        flex: undefined,
        maxHeight: props.besideOwnRequest ? 280 : Math.min(MAX_LIST_HEIGHT, room),
      }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>
        {props.approvals.map((entry) => (
          <ChildApproval
            key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
            entry={entry}
          />
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
