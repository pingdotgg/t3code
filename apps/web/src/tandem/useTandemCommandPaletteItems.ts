import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import type { CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { buildAttachFilesCommandItem } from "../composerAttachmentsPalette";
import { useComposerDraftStore } from "../composerDraftStore";
import { useComposerHandleContext } from "../composerHandleContext";
import type { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { buildProjectBoardCommandItems } from "../projectBoardPalette";
import { projectBoardItems } from "../state/projectBoard";
import { useEnvironmentQuery } from "../state/query";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildRolloverCommandItem } from "../threadRollover";

type NewThreadContext = ReturnType<typeof useHandleNewThread>;

/** Fork command palette actions, listed ahead of upstream's. */
export function useTandemCommandPaletteItems(
  input: Pick<NewThreadContext, "activeThread" | "activeDraftThread" | "handleNewThread">,
): CommandPaletteActionItem[] {
  const { activeThread, activeDraftThread, handleNewThread } = input;
  const startThreadTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const setComposerPrompt = useComposerDraftStore((store) => store.setPrompt);
  const composerHandleRef = useComposerHandleContext();
  const routeTarget = useThreadRouteTarget();
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const environmentId = activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const projectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const boardQuery = useEnvironmentQuery(
    environmentId && projectId ? projectBoardItems({ environmentId, input: { projectId } }) : null,
  );
  const boardItems = boardQuery.data?.items ?? [];
  return [
    ...buildProjectBoardCommandItems({
      activeThread,
      composerTarget: activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : routeDraftId,
      items: boardItems,
    }),
    buildAttachFilesCommandItem({
      hasComposerTarget: activeThread !== null || routeDraftId !== null,
      composerHandleRef,
    }),
    buildRolloverCommandItem({
      activeThread,
      boardItems,
      handleNewThread,
      setPrompt: setComposerPrompt,
      startThreadTurn,
    }),
  ];
}
