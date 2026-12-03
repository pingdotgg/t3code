import {
  presentThreadShell,
  type EnvironmentThread,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveThreadRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";
import { readOffShellThreadAllowed, useOffShellThreadAllowed } from "../lib/archivedThreadsState";
import {
  readThreadDetailSnapshot,
  readThreadShell,
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadLastVisitedAt,
  useThreadStatus,
  useThreadUpdatedAt,
} from "../state/entities";

type ThreadProjection = EnvironmentThread["projection"];

function presentThreadShellFromProjection(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projection: ThreadStructure,
  live: {
    readonly updatedAt: ThreadProjection["updatedAt"];
    readonly lastVisitedAt: ThreadProjection["thread"]["lastVisitedAt"];
  },
): EnvironmentThreadShell {
  const { updatedAt, lastVisitedAt } = live;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadRuntime({ ...projection, updatedAt });
  const pendingRuntimeRequest =
    projection.runtimeRequests.findLast((request) => request.status === "pending") ?? null;
  // Direct links can hydrate detail before the thread enters the shell index.
  return {
    ...presentThreadShell(environmentId, {
      ...projection.thread,
      lastVisitedAt,
      latestRunId: latestRun?.runId ?? null,
      activeRunId: runtime?.activeRunId ?? null,
      status: runtime?.status ?? "idle",
      pendingRuntimeRequest,
      latestVisibleMessage: null,
      latestUserMessageAt:
        projection.messages.findLast((message) => message.role === "user")?.updatedAt ?? null,
      hasActionableProposedPlan: projection.plans.some(
        (plan) => plan.kind === "proposed_plan" && plan.status === "active",
      ),
      providerInstanceHistory: [
        ...new Set(
          projection.providerThreads
            .filter((thread) => thread.appThreadId === threadId && thread.ownerNodeId === null)
            .map((thread) => thread.providerInstanceId),
        ),
      ],
      goal:
        projection.providerThreads.find(
          (thread) => thread.id === projection.thread.activeProviderThreadId,
        )?.goal ?? null,
      itemCount: projection.turnItems.length,
      visibleItemCount: projection.visibleTurnItems.length,
      updatedAt,
    }),
    latestRun,
    runtime,
  };
}

/**
 * Reuses a caller's already-subscribed shell and projection, subscribing to live timestamps only
 * when falling back to the detail projection for an off-shell thread.
 */
export function useThreadShellFallback(
  ref: ScopedThreadRef | null,
  shell: EnvironmentThreadShell | null,
  projection: ThreadStructure | null,
): EnvironmentThreadShell | null {
  const detailRef = ref !== null && shell === null && projection !== null ? ref : null;
  const updatedAt = useThreadUpdatedAt(detailRef);
  const lastVisitedAt = useThreadLastVisitedAt(detailRef);
  if (ref === null) return null;
  if (shell !== null) return shell;
  if (projection === null || projection.thread.deletedAt !== null || updatedAt === null) {
    return null;
  }
  return presentThreadShellFromProjection(ref.environmentId, ref.threadId, projection, {
    updatedAt,
    lastVisitedAt,
  });
}

/**
 * Resolves a thread's shell from the active shell index, falling back to its loaded detail
 * projection for off-shell threads (such as archived threads opened by direct link).
 * Local drafts wait for their server shell rather than opening a premature detail stream.
 */
export function useResolvedThreadShell(
  ref: ScopedThreadRef | null,
  options?: { readonly allowDetailFallback?: boolean },
): EnvironmentThreadShell | null {
  const shell = useQuietThreadShell(ref);
  const hasDraft = useComposerDraftStore((store) =>
    ref === null ? false : store.getDraftThreadByRef(ref) !== null,
  );
  const detailRef =
    ref !== null && shell === null && !hasDraft && options?.allowDetailFallback !== false
      ? ref
      : null;
  const projection = useQuietThreadProjection(detailRef)?.projection ?? null;
  const detailStatus = useThreadStatus(detailRef);
  const offShellAllowed = useOffShellThreadAllowed(
    detailRef,
    detailStatus,
    projection?.thread ?? null,
  );
  return useThreadShellFallback(ref, shell, offShellAllowed ? projection : null);
}

export function readResolvedThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  const shell = readThreadShell(ref);
  if (shell !== null) return shell;
  const detail = readThreadDetailSnapshot(ref);
  if (detail === null || detail.projection.thread.deletedAt !== null) return null;
  if (!readOffShellThreadAllowed(ref, detail.status, detail.projection.thread)) return null;
  return presentThreadShellFromProjection(ref.environmentId, ref.threadId, detail.projection, {
    updatedAt: detail.updatedAt,
    lastVisitedAt: detail.lastVisitedAt,
  });
}
