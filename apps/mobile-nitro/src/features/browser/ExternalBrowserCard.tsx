import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ExternalBrowserControlAction,
  ExternalBrowserOriginApproval,
  ExternalBrowserOriginDecision,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { previewEnvironment, useExternalBrowserSnapshot } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

const ROW = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

/**
 * apps/mobile's ExternalBrowserCard: origin prompts, login/2FA handoffs, and take control / hand
 * back for an agent driving this thread in the user's own browser.
 */
export function ExternalBrowserCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const theme = useTheme();
  const m = useMessages();
  const snapshot = useExternalBrowserSnapshot(environmentId);
  const canOperate = useAtomValue(
    previewEnvironment.externalBrowserControl.permissionAtom(environmentId),
  );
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
    const result = await runAtomCommand(
      appAtomRegistry,
      previewEnvironment.externalBrowserControl,
      {
        environmentId,
        input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
      },
    );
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
    const result = await runAtomCommand(
      appAtomRegistry,
      previewEnvironment.externalBrowserResolveOriginApproval,
      {
        environmentId,
        input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
      },
    );
    setResolvingId(null);
    if (result._tag === "Failure") {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <View
      layout={{ gap: 12, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: needsUser ? `${theme.warningForeground}40` : theme.border,
        cornerRadius: 12,
      }}
    >
      {approvals.map((approval) => (
        <View key={approval.approvalId} layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {m(msg`Allow agent to open ${{ origin: approval.origin }}?`)}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {approval.url}
          </Text>
          <View layout={ROW}>
            <Button
              label={m(msg("Allow"))}
              tone="primary"
              compact
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-thread")}
            />
            <Button
              label={m(msg("Always"))}
              compact
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-always")}
            />
            <Button
              label={m(msg("Deny"))}
              tone="danger"
              compact
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "deny")}
            />
          </View>
        </View>
      ))}

      {handoffs.map((entry) => {
        const key = `${entry.host.clientId}:${entry.tab.tabId}`;
        return (
          <View key={key} layout={{ gap: 8 }}>
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.warningForeground}
              numberOfLines={3}
            >
              {m(msg`Agent needs you: ${{ reason: entry.tab.handoffReason ?? "" }}`)}
            </Text>
            <View layout={ROW}>
              <Button
                label={m(msg("Show tab"))}
                compact
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "show-window")}
              />
              <Button
                label={m(msg("Hand back"))}
                tone="primary"
                compact
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "resume")}
              />
              <Button
                label={m(msg("Stop"))}
                tone="danger"
                compact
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
          <View key={key} layout={{ gap: 8 }}>
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {entry.tab.paused
                ? m(msg`You have control in ${{ host: entry.host.label }}`)
                : m(
                    msg`Agent is browsing ${{ page: entry.tab.title ?? entry.tab.origin ?? "" }} in ${{ host: entry.host.label }}`,
                  )}
            </Text>
            <View layout={ROW}>
              <Button
                label={entry.tab.paused ? m(msg("Hand back")) : m(msg("Take control"))}
                compact
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, entry.tab.paused ? "resume" : "take-control")}
              />
              <Button
                label={m(msg("Stop"))}
                tone="danger"
                compact
                disabled={busyTabKey !== null}
                onPress={() => void send(entry, "stop")}
              />
            </View>
          </View>
        );
      })}

      {errorMessage ? (
        <Text fontSize={12} color={theme.danger} numberOfLines={2}>
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}
