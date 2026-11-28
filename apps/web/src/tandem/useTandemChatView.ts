import type {
  EnvironmentId,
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
import { useState } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { setThreadWorkMode, threadWorkMode } from "../state/workMode";
import { DEFAULT_INTERACTION_MODE } from "../types";
import { useDelegationTurnLink } from "./useDelegationTurnLink";

export type { WorkMode };

/** ChatView's fork state: the thread's work mode and delegation turn links. */
export function useTandemChatView(input: {
  readonly environmentId: EnvironmentId;
  readonly routeKind: "server" | "draft";
  readonly activeThread:
    | {
        readonly id: ThreadId;
        readonly interactionMode?: ProviderInteractionMode | undefined;
      }
    | null
    | undefined;
  readonly serverThread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly interactionMode: ProviderInteractionMode;
  } | null;
  readonly serverProjection: {
    readonly providerTurns: ReadonlyArray<{ readonly id: string }>;
  } | null;
  readonly setThreadInteractionMode: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly interactionMode: ProviderInteractionMode;
      readonly createdAt: string;
    };
  }) => Promise<unknown>;
}) {
  const { environmentId, activeThread, serverThread } = input;
  const onServerRoute = input.routeKind === "server";
  useDelegationTurnLink({
    environmentId: onServerRoute ? environmentId : null,
    projectId: onServerRoute ? (serverThread?.projectId ?? null) : null,
    threadId: onServerRoute ? (serverThread?.id ?? null) : null,
    latestTurnId: input.serverProjection?.providerTurns.at(-1)?.id ?? null,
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
      void input.setThreadInteractionMode({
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

  return {
    workModeProps: { workMode, onWorkModeChange },
    /** Saves the next turn's work mode; runs before the thread's other next-turn settings. */
    persistWorkMode: async (
      threadId: ThreadId,
      mode: WorkMode | undefined,
    ): Promise<AtomCommandResult<void, unknown>> =>
      mapAtomCommandResult(
        await saveThreadWorkMode({ environmentId, input: { threadId, mode: mode ?? workMode } }),
        () => undefined,
      ),
  };
}
