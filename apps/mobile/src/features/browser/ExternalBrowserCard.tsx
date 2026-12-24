import { useAtomValue } from "@effect/atom-react";
import { externalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExternalBrowserOriginDecision } from "@t3tools/contracts/externalBrowser";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Above the composer while a thread uses the user's own browser: the way back to the built-in
 * preview, a site the agent wants to open there, or a browser that went offline. Answering here
 * keeps a phone user from stalling it.
 */
export function ExternalBrowserCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const state = externalBrowserThreadState(
    useAtomValue(previewEnvironment.externalBrowserSnapshot(environmentId)),
    threadId,
  );
  const canOperate = useAtomValue(
    previewEnvironment.externalBrowserResolveOriginApproval.permissionAtom(environmentId),
  );
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const resolveOriginApproval = useAtomCommand(
    previewEnvironment.externalBrowserResolveOriginApproval,
  );
  const [busy, setBusy] = useState(false);
  if (!canOperate) return null;

  const run = async (command: Promise<unknown>) => {
    setBusy(true);
    await command;
    setBusy(false);
  };
  const answer = (
    approval: (typeof state.pendingApprovals)[number],
    decision: ExternalBrowserOriginDecision,
  ) =>
    void run(
      resolveOriginApproval({
        environmentId,
        input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
      }),
    );

  const returnToBuiltInPreview = () =>
    void run(bindThread({ environmentId, input: { threadId, clientId: null } }));

  if (!state.offline && state.pendingApprovals.length === 0) {
    if (state.host === null) return null;
    const waiting = state.tabs.find((tab) => tab.controller === "you");
    return (
      <View className="mx-4 mb-2 flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-card py-1 pl-3.5">
        <Text
          className={
            waiting
              ? "min-w-0 flex-1 text-sm text-foreground"
              : "min-w-0 flex-1 text-sm text-foreground-muted"
          }
          numberOfLines={waiting ? 3 : 1}
        >
          {waiting
            ? gt`Waiting for you in ${{ browser: state.host.label }}: ${{ reason: waiting.handoffReason ?? "" }}`
            : gt`Using ${{ browser: state.host.label }}`}
        </Text>
        <Button
          label={gt`Use built-in preview`}
          tone="text"
          size="compact"
          disabled={busy}
          onPress={returnToBuiltInPreview}
        />
      </View>
    );
  }

  return (
    <View className="mx-4 mb-2 gap-3 rounded-2xl border border-warning-border bg-warning px-3.5 py-3">
      {state.offline ? (
        <View className="flex-row items-center gap-2">
          <Text className="min-w-0 flex-1 text-sm text-foreground">
            {gt`The browser this thread uses is offline.`}
          </Text>
          <Button
            label={gt`Use built-in preview`}
            size="compact"
            disabled={busy}
            onPress={returnToBuiltInPreview}
          />
        </View>
      ) : null}
      {state.pendingApprovals.map((approval) => (
        <View key={approval.approvalId} className="gap-2">
          <Text className="font-t3-medium text-sm text-foreground">
            {gt`The agent wants to open ${{ origin: approval.origin }} in ${{ browser: approval.browserLabel }}.`}
          </Text>
          <View className="flex-row gap-2">
            <Button
              label={gt({ context: "verb, lets the agent open a site" })`Allow`}
              tone="primary"
              size="compact"
              disabled={busy}
              onPress={() => answer(approval, "allow-thread")}
            />
            <Button
              label={gt({ context: "verb, refuses to let the agent open a site" })`Deny`}
              size="compact"
              disabled={busy}
              onPress={() => answer(approval, "deny")}
            />
          </View>
        </View>
      ))}
    </View>
  );
}
