import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
  const [busyTabKey, setBusyTabKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const tabs = (snapshot?.hosts ?? []).flatMap((host) =>
    host.tabs.filter((tab) => tab.threadId === threadId).map((tab) => ({ host, tab })),
  );
  const approvals = (snapshot?.hosts ?? []).flatMap((host) =>
    host.pendingApprovals.filter((approval) => approval.threadId === threadId),
  );
  if (!canOperate || (tabs.length === 0 && approvals.length === 0)) return null;

  const handoffs = tabs.filter(({ tab }) => Boolean(tab.handoffReason));
  const otherTabs = tabs.filter(({ tab }) => !tab.handoffReason);
  const needsUser = handoffs.length > 0 || approvals.length > 0;
  const send = async (entry: (typeof tabs)[number], action: ExternalBrowserControlAction) => {
    const key = `${entry.host.clientId}:${entry.tab.tabId}`;
    if (busyTabKey !== null) return;
    setBusyTabKey(key);
    setErrorMessage(null);
    const result = await control({
      environmentId,
      input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
    });
    setBusyTabKey(null);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };
  const decide = async (
    approval: ExternalBrowserOriginApproval,
    decision: ExternalBrowserOriginDecision,
  ) => {
    if (resolvingId !== null) return;
    setResolvingId(approval.approvalId);
    setErrorMessage(null);
    const result = await resolveApproval({
      environmentId,
      input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
    });
    setResolvingId(null);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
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

      {handoffs.map((entry) => {
        const key = `${entry.host.clientId}:${entry.tab.tabId}`;
        return (
          <View key={key} className="gap-2">
            <Text
              accessibilityRole="alert"
              className="font-t3-medium text-sm text-warning-foreground"
              numberOfLines={3}
            >
              {gt`Agent needs you: ${{ reason: entry.tab.handoffReason ?? "" }}`}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Button
                label={gt`Show tab`}
                size="compact"
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "show-window")}
              />
              <Button
                label={gt`Hand back`}
                tone="primary"
                size="compact"
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "resume")}
              />
              <Button
                label={gt`Stop`}
                tone="danger"
                size="compact"
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "stop")}
              />
            </View>
          </View>
        );
      })}

      {otherTabs.map((entry) => {
        const key = `${entry.host.clientId}:${entry.tab.tabId}`;
        return (
          <View key={key} className="gap-2">
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {entry.tab.paused
                ? gt`You have control in ${{ host: entry.host.label }}`
                : gt`Agent is browsing ${{ page: entry.tab.title ?? entry.tab.origin ?? "" }} in ${{ host: entry.host.label }}`}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Button
                label={entry.tab.paused ? gt`Hand back` : gt`Take control`}
                size="compact"
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, entry.tab.paused ? "resume" : "take-control")}
              />
              <Button
                label={gt`Stop`}
                tone="danger"
                size="compact"
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "stop")}
              />
            </View>
          </View>
        );
      })}

      {errorMessage ? (
        <Text className="text-xs text-danger-foreground" numberOfLines={2}>
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}
