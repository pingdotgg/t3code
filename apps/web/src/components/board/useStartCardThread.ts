import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { newMessageId } from "../../lib/utils";
import { type EnvironmentBoardCard, mutateBoard } from "../../state/board";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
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

/** The thread of a task's requirement, while it is still there to do the task in. */
function homeThreadOf(card: EnvironmentBoardCard, cards: ReadonlyArray<EnvironmentBoardCard>) {
  const requirement = cards.find(
    (entry) => entry.environmentId === card.environmentId && entry.id === card.parentCardId,
  );
  if (requirement === undefined || requirement.homeThreadId === null) return null;
  // A deleted thread leaves the shells; the next task then starts a new one.
  return readThreadShell(scopeThreadRef(card.environmentId, requirement.homeThreadId));
}

/**
 * Hands a card to an agent. A task whose requirement has a thread of its own goes there, queued
 * behind whatever that thread is doing, and that thread opens. Otherwise a new thread opens for it
 * in a project, attached so the card follows the thread from its first send. `fresh` always opens
 * a new thread. Resolves to false when nothing was handed over.
 */
export function useStartCardThread(onOpenThread: (ref: ScopedThreadRef) => void) {
  const gt = useGT();
  const handleNewThread = useNewThreadHandler();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return async (
    card: EnvironmentBoardCard,
    projectId: ProjectId,
    cards: ReadonlyArray<EnvironmentBoardCard>,
    options: { readonly fresh?: boolean } = {},
  ): Promise<boolean> => {
    const failure = gt("Could not update the card");
    const home = options.fresh === true ? null : homeThreadOf(card, cards);
    if (home !== null) {
      const sent = await startTurn({
        environmentId: card.environmentId,
        input: {
          threadId: home.id,
          message: {
            messageId: newMessageId(),
            role: "user",
            // The thread takes the task when it gets to it, not now: it may be in the middle of
            // another one, whose card must stay its own until that one is finished.
            // oxlint-disable-next-line t3code/no-untranslated-copy -- agent-facing, like the brief; the board's own sends use these words
            text: `The board's next task for this thread. Take it with board_start_task (cardId: ${card.id}) when you get to it, then:\n\n${promptForCard(card, cards)}`,
            attachments: [],
          },
          runtimeMode: home.runtimeMode,
          interactionMode: home.interactionMode,
          dispatchMode: "queue",
          createdAt: new Date().toISOString(),
        },
      });
      if (sent._tag === "Failure") {
        if (!isAtomCommandInterrupted(sent)) {
          const cause = squashAtomCommandFailure(sent);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Could not send the task to the requirement thread"),
              description: cause instanceof Error ? cause.message : String(cause),
            }),
          );
        }
        return false;
      }
      onOpenThread(scopeThreadRef(card.environmentId, home.id));
      return true;
    }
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
