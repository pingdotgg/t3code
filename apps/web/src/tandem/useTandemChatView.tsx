import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderInteractionMode,
  ThreadId,
  WorkMode,
} from "@t3tools/contracts";
import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { displayedWorkMode, nativeInteractionMode } from "@t3tools/shared/workMode";
import { useState, type ReactNode } from "react";

import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { useStableCallback } from "../hooks/useStableCallback";
import { useProject } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { setThreadWorkMode, threadWorkMode } from "../state/workMode";
import { DEFAULT_INTERACTION_MODE } from "../types";
import { TandemChatContext, type TandemChatState } from "./TandemChatContext";
import { useBoardSurfaceActions } from "./useBoardSurfaceActions";
import { useDelegationTurnLink } from "./useDelegationTurnLink";

/** ChatView's fork state: work mode, delegation turn links, board surface and timeline notes. */
export function useTandemChatView(
  route: { readonly environmentId: EnvironmentId; readonly routeKind: "server" | "draft" },
  activeThread:
    | {
        readonly id: ThreadId;
        readonly environmentId: EnvironmentId;
        readonly projectId: ProjectId;
        readonly interactionMode?: ProviderInteractionMode | undefined;
        readonly worktreePath?: string | null | undefined;
      }
    | null
    | undefined,
  serverThread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly interactionMode: ProviderInteractionMode;
  } | null,
  serverProjection: {
    readonly providerTurns: ReadonlyArray<
      Pick<OrchestrationV2ProviderTurn, "id" | "turnTokenUsage" | "tokenUsage">
    >;
  } | null,
) {
  const { environmentId } = route;
  const onServerRoute = route.routeKind === "server";
  useDelegationTurnLink({
    environmentId: onServerRoute ? environmentId : null,
    projectId: onServerRoute ? (serverThread?.projectId ?? null) : null,
    threadId: onServerRoute ? (serverThread?.id ?? null) : null,
    latestTurnId: serverProjection?.providerTurns.at(-1)?.id ?? null,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });

  const saveThreadWorkMode = useAtomCommand(setThreadWorkMode, { reportFailure: false });
  const workModeQuery = useEnvironmentQuery(
    activeThread ? threadWorkMode({ environmentId, input: { threadId: activeThread.id } }) : null,
  );
  const [pickedWorkMode, setPickedWorkMode] = useState<{
    readonly threadId: ThreadId;
    readonly mode: WorkMode;
  } | null>(null);
  const pickedMode =
    pickedWorkMode !== null && pickedWorkMode.threadId === activeThread?.id
      ? pickedWorkMode.mode
      : null;
  const workMode = displayedWorkMode({
    stored: pickedMode ?? workModeQuery.data?.mode ?? null,
    interactionMode: activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
  });
  const handleWorkModeChange = (mode: WorkMode) => {
    const threadIdForMode = activeThread?.id;
    if (threadIdForMode) {
      setPickedWorkMode({ threadId: threadIdForMode, mode });
      void saveThreadWorkMode({
        environmentId,
        input: { threadId: threadIdForMode, mode },
      });
    }
    const nextInteractionMode = nativeInteractionMode(mode);
    if (serverThread && nextInteractionMode !== serverThread.interactionMode) {
      void setThreadInteractionMode({
        environmentId,
        input: {
          threadId: serverThread.id,
          interactionMode: nextInteractionMode,
          createdAt: new Date().toISOString(),
        },
      });
    }
  };
  const onWorkModeChange = useStableCallback(handleWorkModeChange);

  const activeThreadRef = useActiveThreadRef(activeThread);
  const activeProject = useProject(
    activeThread ? scopeProjectRef(activeThread.environmentId, activeThread.projectId) : null,
  );
  const { addBoardSurfaceStable } = useBoardSurfaceActions(activeThreadRef, activeProject);
  const context: TandemChatState = {
    workMode,
    onWorkModeChange,
    onAddBoard: addBoardSurfaceStable,
    boardAvailable: activeProject !== null,
  };

  return {
    workModeProps: { workMode, onWorkModeChange },
    timelineProps: {
      threadWorktreePath: activeThread?.worktreePath ?? null,
      providerTurns: serverProjection?.providerTurns,
    },
    provide: (children: ReactNode) => (
      <TandemChatContext value={context}>{children}</TandemChatContext>
    ),
    /**
     * Saves the next turn's work mode; runs before the thread's other next-turn settings.
     * Only the composer send passes `workMode`; other callers keep the displayed one.
     */
    persistWorkMode: async (input: {
      readonly threadId: ThreadId;
      readonly workMode?: WorkMode | undefined;
    }): Promise<AtomCommandResult<void, unknown>> =>
      mapAtomCommandResult(
        await saveThreadWorkMode({
          environmentId,
          input: { threadId: input.threadId, mode: input.workMode ?? workMode },
        }),
        () => undefined,
      ),
  };
}
