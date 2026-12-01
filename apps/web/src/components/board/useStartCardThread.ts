import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { type EnvironmentBoardCard, mutateBoard } from "../../state/board";
import { taskPrompt } from "./boardTasks.logic";

/** The first message for a card's thread; a task also carries its requirement and upstream work. */
function promptForCard(
  card: EnvironmentBoardCard,
  cards: ReadonlyArray<EnvironmentBoardCard>,
): string {
  if (card.parentCardId === null) return taskPrompt(card, null, []);
  const sameBoard = cards.filter((entry) => entry.environmentId === card.environmentId);
  const requirement = sameBoard.find((entry) => entry.id === card.parentCardId) ?? null;
  // Its own requirement's tasks, and any other card it waits on, whose line goes in the brief.
  const siblings = sameBoard
    .filter(
      (entry) => entry.parentCardId === card.parentCardId || card.blockedBy.includes(entry.id),
    )
    .map((entry) => {
      if (entry.parentCardId === card.parentCardId || entry.summaryHeadline !== null) return entry;
      // Another requirement not yet accepted has no line of its own: its tasks' lines say it.
      const lines = sameBoard
        .filter((part) => part.parentCardId === entry.id && part.archivedAt === null)
        .flatMap((part) => (part.summaryHeadline === null ? [] : [part.summaryHeadline]));
      return lines.length === 0 ? entry : { ...entry, summaryHeadline: lines.join("; ") };
    });
  return taskPrompt(card, requirement, siblings);
}

/**
 * Opens a new thread for a card in a project and attaches it, so the card follows the thread from
 * its first send. Resolves to false when nothing opened.
 */
export function useStartCardThread() {
  const gt = useGT();
  const handleNewThread = useNewThreadHandler();
  return async (
    card: EnvironmentBoardCard,
    projectId: ProjectId,
    cards: ReadonlyArray<EnvironmentBoardCard>,
  ): Promise<boolean> => {
    const failure = gt("Could not update the card");
    if (card.projectId !== projectId) {
      await mutateBoard(
        card.environmentId,
        { type: "card.update", cardId: card.id, projectId },
        failure,
      );
    }
    const opened = await handleNewThread(scopeProjectRef(card.environmentId, projectId), {
      prompt: promptForCard(card, cards),
    }).catch(() => null);
    if (opened === null) return false;
    // The draft already owns its thread id, so the card follows the thread from its first send.
    return mutateBoard(
      card.environmentId,
      { type: "card.attachThread", cardId: card.id, threadId: opened.threadId },
      failure,
    );
  };
}
