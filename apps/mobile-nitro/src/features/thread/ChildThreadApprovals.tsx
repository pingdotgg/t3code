import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import type { DetailRoutes } from "../../routes.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom, environmentThreadShells } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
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

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const inputs = useAtomValue(environmentThreadShells.childThreadInputsAtom(props.threadRef));
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  if (approvals.length === 0) {
    const child = inputs[0];
    if (!child) return null;
    return (
      <Pressable
        layout={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14 }}
        onPress={() => {
          const target = {
            environmentId: child.environmentId,
            threadId: child.id,
            title: child.title,
          };
          if (child.linked) {
            navigation.push("LinkedThread", {
              ...target,
              viaEnvironmentId: child.linked.parent.environmentId,
              label: child.linked.label,
            });
          } else navigation.push("Thread", { ...target, subtitle: "" });
        }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {childThreadInputsTitle(inputs, m)}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={1}>
          {child.title}
        </Text>
      </Pressable>
    );
  }
  if (approvals.length === 1) {
    const only = approvals[0]!;
    return <ChildApproval entry={only} />;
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
            key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
            entry={entry}
          />
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
