import { useAtomValue } from "@effect/atom-react";
import { useRoute, type RouteProp } from "@react-navigation/native";
import { useState } from "react";
import { useMessages } from "gt-react-native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type {
  EnvironmentThreadOutline,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../lib/scopedEntities";
import { useProject, useQuietThreadShell } from "./entities";
import { environmentThreadDetails } from "./threads";
import {
  resolvePendingThreadCreation,
  pendingThreadCreationOutcomesAtom,
  pendingThreadCreationShell,
  selectThreadCreationDetail,
  type PendingThreadCreation,
} from "./pending-thread-creation";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "./use-remote-environment-registry";
import { useThreadOutboxMessages } from "./use-thread-outbox";
type ThreadSelectionRouteParams = {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
};

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const EMPTY_THREAD_OUTLINE_ATOM = Atom.make<EnvironmentThreadOutline | null>(null).pipe(
  Atom.withLabel("mobile-thread-selection-outline:empty"),
);
const EMPTY_DETAIL_SHELL_ATOM = Atom.make<ReturnType<typeof threadDetailToShell>>(null).pipe(
  Atom.withLabel("mobile-thread-selection-detail-shell:empty"),
);

function latestUserMessageAt(
  projection: ThreadStructure,
): OrchestrationV2ThreadShell["latestUserMessageAt"] {
  for (let index = projection.messages.length - 1; index >= 0; index -= 1) {
    const message = projection.messages[index];
    if (message?.role === "user") {
      return message.createdAt;
    }
  }

  return null;
}

function threadDetailToShell(projection: ThreadStructure | null) {
  if (projection === null) return null;
  const thread = projection.thread;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadStructureRuntime(projection);
  const pendingRequest =
    projection.runtimeRequests.find((request) => request.status === "pending") ?? null;
  const latestRunRecord = projection.runs.at(-1);
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    linkedPullRequest: thread.linkedPullRequest ?? null,
    pullRequests: thread.pullRequests,
    branchPullRequest: thread.branchPullRequest ?? null,
    activeProviderThreadId: thread.activeProviderThreadId,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    ...(thread.delegatedFrom == null ? {} : { delegatedFrom: thread.delegatedFrom }),
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    latestRunId: latestRun?.runId ?? null,
    activeRunId: runtime?.activeRunId ?? null,
    status: runtime?.status ?? "idle",
    pendingRuntimeRequest:
      pendingRequest === null
        ? null
        : { id: pendingRequest.id, kind: pendingRequest.kind, createdAt: pendingRequest.createdAt },
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessageAt(projection),
    hasActionableProposedPlan: false,
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: thread.createdAt,
    updatedAt:
      latestRunRecord?.completedAt ??
      latestRunRecord?.startedAt ??
      latestRunRecord?.requestedAt ??
      thread.createdAt,
    archivedAt: thread.archivedAt,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt,
    unsettledAt: thread.unsettledAt,
    activeOrderKey: thread.activeOrderKey,
    autoSettleDisabledAt: thread.autoSettleDisabledAt,
    promptSuggestionsDisabled: thread.promptSuggestionsDisabled,
    pinnedAt: thread.pinnedAt,
    pinOrderKey: thread.pinOrderKey,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    deletedAt: thread.deletedAt,
  } satisfies Parameters<typeof presentThreadShell>[1];
}

function useResolvedThreadSelection(params: ThreadSelectionRouteParams | undefined) {
  const resolve = useMessages();
  const routeParams = params ?? {};
  const routeEnvironmentId = firstRouteParam(routeParams.environmentId);
  const routeThreadId = firstRouteParam(routeParams.threadId);
  // Retain the last complete thread ref while closing routes drop params.
  const [lastRouteThreadRef, setLastRouteThreadRef] = useState<ScopedThreadRef | null>(null);
  if (
    routeEnvironmentId !== null &&
    routeThreadId !== null &&
    (lastRouteThreadRef?.environmentId !== routeEnvironmentId ||
      lastRouteThreadRef.threadId !== routeThreadId)
  ) {
    setLastRouteThreadRef({
      environmentId: EnvironmentId.make(routeEnvironmentId),
      threadId: ThreadId.make(routeThreadId),
    });
  }
  const selectedThreadRef =
    routeEnvironmentId !== null && routeThreadId !== null
      ? lastRouteThreadRef?.environmentId === routeEnvironmentId &&
        lastRouteThreadRef.threadId === routeThreadId
        ? lastRouteThreadRef
        : {
            environmentId: EnvironmentId.make(routeEnvironmentId),
            threadId: ThreadId.make(routeThreadId),
          }
      : lastRouteThreadRef;
  const selectedThreadShell = useQuietThreadShell(selectedThreadRef);
  const selectedThreadKey =
    selectedThreadRef === null
      ? null
      : scopedThreadKey(selectedThreadRef.environmentId, selectedThreadRef.threadId);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const creationOutcome = useAtomValue(pendingThreadCreationOutcomesAtom);
  const { pendingCreation, detailRef: selectedThreadDetailRef } = selectThreadCreationDetail({
    threadRef: selectedThreadRef,
    threadKey: selectedThreadKey,
    queuedMessagesByThreadKey,
    outcomes: creationOutcome,
  });
  const [previousCreation, setPreviousCreation] = useState<PendingThreadCreation | null>(null);
  const needsDetail =
    selectedThreadShell === null || pendingCreation !== null || previousCreation !== null;
  const selectedThreadDetail =
    useAtomValue(
      needsDetail && selectedThreadDetailRef !== null
        ? environmentThreadDetails.threadOutlineAtom(selectedThreadDetailRef)
        : EMPTY_THREAD_OUTLINE_ATOM,
    )?.projection ?? null;
  // Run status and row counts come from the rows; held while equal so tool updates skip this screen.
  const selectedThreadDetailShell = useAtomValue(
    needsDetail && selectedThreadDetailRef !== null
      ? environmentThreadDetails.structureValueAtom(selectedThreadDetailRef, threadDetailToShell)
      : EMPTY_DETAIL_SHELL_ATOM,
  );
  const selectedThread =
    selectedThreadShell ??
    (selectedThreadRef !== null && selectedThreadDetailShell !== null
      ? presentThreadShell(selectedThreadRef.environmentId, selectedThreadDetailShell)
      : pendingCreation !== null
        ? pendingThreadCreationShell(pendingCreation.message, resolve)
        : null);
  const resolvedCreation = resolvePendingThreadCreation({
    threadKey: selectedThreadKey,
    pending: pendingCreation,
    previous: previousCreation,
    detail: selectedThreadDetail,
  });
  // Compare pendingCreation contents; new render-time objects would otherwise continually set state.
  const creationUnchanged =
    resolvedCreation === previousCreation ||
    (resolvedCreation !== null &&
      previousCreation !== null &&
      resolvedCreation.message === previousCreation.message &&
      resolvedCreation.outcome === previousCreation.outcome);
  if (!creationUnchanged) {
    setPreviousCreation(resolvedCreation);
  }
  const selectedThreadCreation = creationUnchanged ? previousCreation : resolvedCreation;
  const selectedProjectRef: ScopedProjectRef | null =
    selectedThread === null
      ? null
      : {
          environmentId: selectedThread.environmentId,
          projectId: selectedThread.projectId,
        };
  const selectedThreadProject = useProject(selectedProjectRef);
  const selectedEnvironmentId = selectedThread?.environmentId ?? null;
  const selectedEnvironmentConnection = useSavedRemoteConnection(selectedEnvironmentId);
  const selectedEnvironmentRuntime = useRemoteEnvironmentRuntime(selectedEnvironmentId);

  return {
    selectedThreadRef,
    selectedThread,
    /** Whether the shell rows hold the thread; `selectedThread` can also come from its detail. */
    selectedThreadListed: selectedThreadShell !== null,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
    selectedEnvironmentRuntime,
  };
}

type ThreadSelectionState = ReturnType<typeof useResolvedThreadSelection>;

export function useThreadSelection(): ThreadSelectionState {
  const route = useRoute<RouteProp<Record<string, ThreadSelectionRouteParams | undefined>>>();
  return useResolvedThreadSelection(route.params);
}
