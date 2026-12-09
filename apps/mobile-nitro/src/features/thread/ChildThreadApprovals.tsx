import { useAtomValue } from "@effect/atom-react";
import type {
  ChildThreadApproval,
  ChildThreadUserOnlyCard,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom, childThreadUserOnlyCardsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingSecretRequest } from "./AgentRequestCards.tsx";
import { PendingLinkRequest } from "./LinkRequestCard.tsx";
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

function ChildUserOnlyCard(props: { readonly entry: ChildThreadUserOnlyCard }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const { item } = entry;
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {item.type === "link_request"
          ? m(msg`Link request from ${{ title: entry.title }}`)
          : m(msg`Secret request from ${{ title: entry.title }}`)}
      </Text>
      {item.type === "link_request" ? (
        <PendingLinkRequest environmentId={entry.thread.environmentId} item={item} />
      ) : (
        <PendingSecretRequest environmentId={entry.thread.environmentId} item={item} />
      )}
    </View>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const userOnlyCards = useAtomValue(childThreadUserOnlyCardsAtom(props.threadRef));
  const entries = [
    ...approvals.map((entry) => (
      <ChildApproval
        key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
        entry={entry}
      />
    )),
    ...userOnlyCards.map((entry) => (
      <ChildUserOnlyCard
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
