import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { useEnvironmentQuery } from "../../state/query";
import { sessionUsageAtom } from "../../state/sessionUsage";
import { threadEnvironment } from "../../state/threads";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { useQuietThreadProjection } from "../../state/entities";
import { useRetainedValue } from "../Sidebar.logic";
import { newMessageId } from "../../lib/utils";
import { ContextWindowMeter } from "../chat/ContextWindowMeter";
import { providerSupportsManualCompaction } from "../chat/compaction.logic";
import type { SidebarThreadSummary } from "../../types";

const NO_PROVIDERS_ATOM = Atom.make(null);

export function SessionContextMeter({
  thread,
  driverKind,
  modelLabel,
  cwd,
}: {
  thread: SidebarThreadSummary;
  driverKind: ProviderDriverKind | null;
  modelLabel: string;
  cwd: string | null;
}) {
  const canRead = useEnvironmentScope(thread.environmentId, AuthDiagnosticsReadScope);
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const query = useEnvironmentQuery(canRead ? sessionUsageAtom(thread.environmentId) : null);
  const context = query.data?.threadContexts?.find((entry) => entry.threadId === thread.id);
  const [pending, setPending] = useState(false);
  const send = useOrchestrationCommand(threadEnvironment.startTurn, "Failed to compact context");
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const advertisedCompaction = useAtomValue(
    driverKind === "antigravity"
      ? serverEnvironment.providersValueAtom(thread.environmentId)
      : NO_PROVIDERS_ATOM,
    (providers) =>
      providerSupportsManualCompaction(
        providers?.find((provider) => provider.instanceId === instanceId),
        cwd,
      ),
  );
  const supported = driverKind === "claudeAgent" || driverKind === "codex" || advertisedCompaction;
  const compact = async () => {
    if (!canOperate || pending || !supported) return;
    setPending(true);
    await send({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        message: { messageId: newMessageId(), role: "user", text: "/compact", attachments: [] },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "queue",
      },
    }).finally(() => setPending(false));
  };
  const projection = useQuietThreadProjection(
    thread.runtime?.activeRunId != null
      ? { environmentId: thread.environmentId, threadId: thread.id }
      : null,
  )?.projection;
  const providerThread = projection?.providerThreads.find(
    (entry) => entry.id === projection.thread.activeProviderThreadId,
  );
  const contextKey = `${thread.environmentId}:${thread.id}:${thread.activeProviderThreadId}`;
  const nativeUsage = projection
    ? latestProviderTurnTokenUsage(
        projection.providerTurns.filter((entry) => entry.providerThreadId === providerThread?.id),
        projection,
        providerThread,
      )
    : null;
  const retainedNativeUsage = useRetainedValue(contextKey, nativeUsage);
  const retainedProvider = useRetainedValue(contextKey, providerThread ?? null);
  const retainedLive = deriveLatestContextWindowSnapshot([], retainedNativeUsage, retainedProvider);
  const reported =
    context && thread.activeProviderThreadId
      ? deriveLatestContextWindowSnapshot([], null, {
          id: thread.activeProviderThreadId,
          contextUsage: context.usage,
          updatedAt: DateTime.makeUnsafe(context.updatedAt),
        })
      : null;
  const usage =
    retainedLive &&
    (!reported || Date.parse(retainedLive.updatedAt) > Date.parse(reported.updatedAt))
      ? retainedLive
      : reported;
  return (
    <ContextWindowMeter
      compact
      usage={usage}
      modelDisplayName={modelLabel}
      onCompact={() => {
        void compact();
      }}
      compactDisabled={!canOperate || pending || !supported}
      compactDisabledReason={
        !canOperate
          ? "Read-only connection"
          : !supported
            ? "Model cannot compact"
            : pending
              ? "Compacting…"
              : null
      }
    />
  );
}
