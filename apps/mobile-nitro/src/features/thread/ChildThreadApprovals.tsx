import { useAtomValue } from "@effect/atom-react";
import type {
  ChildThreadApproval,
  ChildThreadSecretRequest,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom, childThreadSecretRequestsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingSecretRequest } from "./AgentRequestCards.tsx";
import { PendingApprovalCard } from "./RequestCards.tsx";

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

function ChildSecretRequest(props: { readonly entry: ChildThreadSecretRequest }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Secret request from ${{ title: entry.title }}`)}
      </Text>
      <PendingSecretRequest environmentId={entry.thread.environmentId} item={entry.item} />
    </View>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const secretRequests = useAtomValue(childThreadSecretRequestsAtom(props.threadRef));
  const entries = [
    ...approvals.map((entry) => (
      <ChildApproval
        key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
        entry={entry}
      />
    )),
    ...secretRequests.map((entry) => (
      <ChildSecretRequest
        key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.item.id}`}
        entry={entry}
      />
    )),
  ];
  if (entries.length === 0) return null;
  if (entries.length === 1) return entries[0]!;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 280 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>{entries}</ScrollViewContent>
    </ScrollView>
  );
}
