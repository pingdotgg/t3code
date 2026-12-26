import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { continuableT3SubagentRunId } from "../settings/providerFallback.logic";

/**
 * Shown above the composer on an interrupted T3 subagent thread so the user can hand it off to
 * the next eligible provider while keeping child work, context, and same-model resume intact.
 */
export function SubagentContinuationCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
  readonly queueHeld?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const resumeQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { thread, environmentId, canOperate, queueHeld = false } = props;
  if (!canOperate || thread.source.status !== "interrupted") return null;
  const runId = continuableT3SubagentRunId(thread.source);
  if (runId === null) return null;

  const handleContinue = async () => {
    if (pending) return;
    void Haptics.selectionAsync();
    setPending(true);
    setError(null);
    const result = await startTurn({
      environmentId,
      input: {
        creationSource: "mobile",
        threadId: thread.id,
        manualContinuationOfRunId: runId,
        useProviderFallback: true,
        message: {
          messageId: MessageId.make(uuidv4()),
          role: "user",
          text: "",
          attachments: [],
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "start",
      },
    });
    if (AsyncResult.isFailure(result)) {
      setPending(false);
      const cause = squashAtomCommandFailure(result);
      setError(
        errorDisplayMessage(cause, m) ?? gt`Could not continue subagent on the next provider.`,
      );
      return;
    }
    if (queueHeld) {
      await resumeQueue({ environmentId, input: { threadId: thread.id } });
    }
    setPending(false);
  };

  return (
    <View className="mx-3 mb-2 flex-row gap-2.5 rounded-xl border border-border-subtle bg-screen p-3">
      <View className="pt-0.5">
        <SymbolView
          name="arrow.left.arrow.right"
          size={16}
          tintColorClassName="accent-primary-text"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm text-foreground">
          {gt`Subagent interrupted. Continue on the next provider to keep its work and context.`}
        </Text>
        <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: pending, busy: pending }}
            disabled={pending}
            hitSlop={{ left: 8, right: 8 }}
            onPress={() => void handleContinue()}
            className="min-h-11 justify-center active:opacity-70"
          >
            <Text
              className={
                pending
                  ? "text-sm font-t3-medium text-foreground-muted"
                  : "text-sm font-t3-medium text-primary"
              }
            >
              {pending ? gt`Continuing…` : gt`Continue on next provider`}
            </Text>
          </Pressable>
        </View>
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
