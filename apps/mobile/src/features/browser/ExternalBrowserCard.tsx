import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ExternalBrowserControlAction,
  ExternalBrowserOriginApproval,
  ExternalBrowserOriginDecision,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { previewEnvironment, useExternalBrowserSnapshot } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Above the composer while an agent drives this thread in the user's own browser: origin
 * prompts, login/2FA handoffs, and take control / hand back, so a phone user never stalls it.
 */
export function ExternalBrowserCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const snapshot = useExternalBrowserSnapshot(environmentId);
  const canOperate = useAtomValue(
    previewEnvironment.externalBrowserControl.permissionAtom(environmentId),
  );
  const control = useAtomCommand(previewEnvironment.externalBrowserControl);
  const resolveApproval = useAtomCommand(previewEnvironment.externalBrowserResolveOriginApproval);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const tabs = (snapshot?.hosts ?? []).flatMap((host) =>
    host.tabs.filter((tab) => tab.threadId === threadId).map((tab) => ({ host, tab })),
  );
  const approvals = (snapshot?.hosts ?? []).flatMap((host) =>
    host.pendingApprovals.filter((approval) => approval.threadId === threadId),
  );
  const active = tabs[0];
  if (!canOperate || (active === undefined && approvals.length === 0)) return null;

  const handoff = tabs.find(({ tab }) => tab.handoffReason);
  const needsUser = handoff !== undefined || approvals.length > 0;
  const send = (entry: (typeof tabs)[number], action: ExternalBrowserControlAction) =>
    void control({
      environmentId,
      input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
    });
  const decide = async (
    approval: ExternalBrowserOriginApproval,
    decision: ExternalBrowserOriginDecision,
  ) => {
    if (resolvingId !== null) return;
    setResolvingId(approval.approvalId);
    await resolveApproval({
      environmentId,
      input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
    });
    setResolvingId(null);
  };

  return (
    <View
      className={cn(
        "mx-4 mb-2 gap-3 rounded-2xl border px-3.5 py-3",
        needsUser ? "border-warning-border bg-warning" : "border-border bg-card",
      )}
    >
      {approvals.map((approval) => (
        <View key={approval.approvalId} className="gap-2">
          <View>
            <Text className="font-t3-medium text-sm text-foreground" numberOfLines={2}>
              {gt`Allow agent to open ${{ origin: approval.origin }}?`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {approval.url}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Allow`}
              tone="primary"
              size="compact"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-thread")}
            />
            <Button
              label={gt`Always`}
              size="compact"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-always")}
            />
            <Button
              label={gt`Deny`}
              tone="danger"
              size="compact"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "deny")}
            />
          </View>
        </View>
      ))}

      {handoff ? (
        <View className="gap-2">
          <Text
            accessibilityRole="alert"
            className="font-t3-medium text-sm text-warning-foreground"
            numberOfLines={3}
          >
            {gt`Agent needs you: ${{ reason: handoff.tab.handoffReason ?? "" }}`}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Show tab`}
              size="compact"
              onPress={() => send(handoff, "show-window")}
            />
            <Button
              label={gt`Hand back`}
              tone="primary"
              size="compact"
              onPress={() => send(handoff, "resume")}
            />
          </View>
        </View>
      ) : active ? (
        <View className="gap-2">
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {active.tab.paused
              ? gt`You have control in ${{ host: active.host.label }}`
              : gt`Agent is browsing ${{ page: active.tab.title ?? active.tab.origin ?? "" }} in ${{ host: active.host.label }}`}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={active.tab.paused ? gt`Hand back` : gt`Take control`}
              size="compact"
              onPress={() => send(active, active.tab.paused ? "resume" : "take-control")}
            />
            <Button
              label={gt`Stop`}
              tone="danger"
              size="compact"
              onPress={() => send(active, "stop")}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
