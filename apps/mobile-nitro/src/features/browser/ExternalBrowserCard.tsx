import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { externalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExternalBrowserOriginDecision } from "@t3tools/contracts/externalBrowser";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { previewEnvironment } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

/**
 * apps/mobile's ExternalBrowserCard: above the composer while a thread uses the user's own
 * browser, for the way back to the built-in preview, a site the agent wants to open there, or a
 * browser that went offline.
 */
export function ExternalBrowserCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const state = externalBrowserThreadState(
    useAtomValue(previewEnvironment.externalBrowserSnapshot(environmentId)),
    threadId,
  );
  const canOperate = useAtomValue(
    previewEnvironment.externalBrowserResolveOriginApproval.permissionAtom(environmentId),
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
      runAtomCommand(appAtomRegistry, previewEnvironment.externalBrowserResolveOriginApproval, {
        environmentId,
        input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
      }),
    );

  const returnToBuiltInPreview = () =>
    void run(
      runAtomCommand(appAtomRegistry, previewEnvironment.externalBrowserBindThread, {
        environmentId,
        input: { threadId, clientId: null },
      }),
    );

  if (!state.offline && state.pendingApprovals.length === 0) {
    if (state.host === null) return null;
    const waiting = state.tabs.find((tab) => tab.controller === "you");
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 14,
          paddingTop: 4,
          paddingBottom: 4,
          borderWidth: 1,
        }}
        style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 16 }}
      >
        <Text
          fontSize={14}
          color={waiting ? theme.foreground : theme.muted}
          numberOfLines={waiting ? 3 : 1}
          layout={{ flex: 1, minWidth: 0 }}
        >
          {waiting
            ? m(
                msg`Waiting for you in ${{ browser: state.host.label }}: ${{ reason: waiting.handoffReason ?? "" }}`,
              )
            : m(msg`Using ${{ browser: state.host.label }}`)}
        </Text>
        <Button
          label={m(msg("Use built-in preview"))}
          tone="text"
          compact
          disabled={busy}
          onPress={returnToBuiltInPreview}
        />
      </View>
    );
  }

  return (
    <View
      layout={{ gap: 12, padding: 14, borderWidth: 1 }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      {state.offline ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={14} color={theme.foreground} layout={{ flex: 1, minWidth: 0 }}>
            {m(msg("The browser this thread uses is offline."))}
          </Text>
          <Button
            label={m(msg("Use built-in preview"))}
            compact
            disabled={busy}
            onPress={returnToBuiltInPreview}
          />
        </View>
      ) : null}
      {state.pendingApprovals.map((approval) => (
        <View key={approval.approvalId} layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(
              msg`The agent wants to open ${{ origin: approval.origin }} in ${{ browser: approval.browserLabel }}.`,
            )}
          </Text>
          <View layout={{ flexDirection: "row", gap: 8 }}>
            <Button
              label={m(msg({ context: "verb, lets the agent open a site" })`Allow`)}
              tone="primary"
              compact
              disabled={busy}
              onPress={() => answer(approval, "allow-thread")}
            />
            <Button
              label={m(msg({ context: "verb, refuses to let the agent open a site" })`Deny`)}
              compact
              disabled={busy}
              onPress={() => answer(approval, "deny")}
            />
          </View>
        </View>
      ))}
    </View>
  );
}
