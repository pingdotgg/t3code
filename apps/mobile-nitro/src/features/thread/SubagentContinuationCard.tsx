import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { continueSubagentOnNextProvider } from "../../state/threadRun.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { continuableT3SubagentRunId } from "../settings/providerFallback.logic.ts";

/**
 * Shown above the composer on an interrupted T3 subagent thread so the user can hand it off to
 * the next eligible provider while keeping child work, context, and same-model resume intact.
 */
export function SubagentContinuationCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { thread, environmentId, canOperate } = props;
  if (!canOperate || thread.source.status !== "interrupted") return null;
  const runId = continuableT3SubagentRunId(thread.source);
  if (runId === null) return null;

  const handleContinue = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await continueSubagentOnNextProvider({
      environmentId,
      threadId: thread.id,
      runId,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not continue subagent on the next provider.")),
      );
    }
  };

  return (
    <View
      layout={{ flexDirection: "row", gap: 10, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: theme.borderSubtle,
        cornerRadius: 12,
      }}
    >
      <View layout={{ paddingTop: 2 }}>
        <Icon name="arrow.left.arrow.right" size={16} color={theme.primaryText} />
      </View>
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
          {m(
            msg(
              "Subagent interrupted. Continue on the next provider to keep its work and context.",
            ),
          )}
        </Text>
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            columnGap: 16,
            marginTop: -8,
            marginBottom: -12,
          }}
        >
          <Pressable
            onPress={() => void handleContinue()}
            disabled={pending}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text fontSize={14} fontWeight="medium" color={pending ? theme.muted : theme.primary}>
              {pending ? m(msg("Continuing…")) : m(msg("Continue on next provider"))}
            </Text>
          </Pressable>
        </View>
        {error ? (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
