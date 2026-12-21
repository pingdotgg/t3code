import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  BOT_TODO_FILE,
  applyPendingBotTodoCloses,
  applyPendingBotTodoDeletes,
  areAllReviewBotTodosStaged,
  botTodoCloseDraftsAtom,
  botTodoCloseSendingAtom,
  botTodoPendingClosesAtom,
  botTodoPendingDeletesAtom,
  countReviewBotTodos,
  countStagedBotTodosToClose,
  createBotTodoCloser,
  parseBotTodoTree,
  reviewBotTodoIds,
  stagedBotTodoCloseDisplayIds,
  toggleAllReviewBotTodoCloseDrafts,
  toggleBotTodoCloseDraft,
  type BotTodo,
  type BotTodoTree,
} from "@t3tools/client-runtime/state/bot-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MessageId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react-native";
import { useEffect } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useBotFolderFile } from "./BotQuestions";

const mobileBotTodoCloser = createBotTodoCloser({
  registry: appAtomRegistry,
  readShell: readThreadShell,
  readQueuedRuns: (ref) =>
    appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref))?.queuedRuns ?? [],
  startTurn: (args) =>
    runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, args, {
      label: "close review bot to-dos",
      reportFailure: false,
    }),
  editQueuedRun: (args) =>
    runAtomCommand(appAtomRegistry, threadEnvironment.editQueuedRun, args, {
      label: "update queued closed bot to-dos",
      reportFailure: false,
    }),
  newMessageId: () => MessageId.make(uuidv4()),
});

/** Reads the bot's to-do list on mobile with optimistic deletions and review closes applied. */
export function useBotTodos(environmentId: EnvironmentId, botShell: EnvironmentThreadShell | null) {
  const todoFile = useBotFolderFile(environmentId, botShell, BOT_TODO_FILE);
  const file = todoFile.data;
  const rawTodos = file === null || file.exists === false ? null : parseBotTodoTree(file.contents);
  const pendingDeletedIds = useAtomValue(botTodoPendingDeletesAtom(environmentId));
  const pendingClosedIds = useAtomValue(botTodoPendingClosesAtom(environmentId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes optimistic close state once the list file confirms the item left review
  useEffect(() => {
    if (rawTodos !== null) {
      mobileBotTodoCloser.prune(environmentId, reviewBotTodoIds(rawTodos));
    }
  }, [environmentId, rawTodos]);

  const todos =
    rawTodos === null
      ? null
      : applyPendingBotTodoCloses(
          applyPendingBotTodoDeletes(rawTodos, pendingDeletedIds),
          pendingClosedIds,
        );

  return {
    todoFile,
    file,
    rawTodos,
    todos,
    reviewCount: countReviewBotTodos(todos),
  };
}

/** Reads and updates staged review-close selections on mobile, scoped to views that render them. */
export function useMobileBotTodoCloseDrafts(
  environmentId: EnvironmentId,
  todos: BotTodoTree | null,
) {
  const draftsAtom = botTodoCloseDraftsAtom(environmentId);
  const drafts = useAtomValue(draftsAtom);
  const setDrafts = useAtomSet(draftsAtom);
  const sending = useAtomValue(botTodoCloseSendingAtom(environmentId));
  return {
    stagedDisplayIds: stagedBotTodoCloseDisplayIds(todos, drafts),
    stagedCount: countStagedBotTodosToClose(todos, drafts),
    allReviewStaged: areAllReviewBotTodosStaged(todos, drafts),
    sending,
    toggleDraft: (tree: BotTodoTree, todo: BotTodo) => {
      setDrafts((current) => toggleBotTodoCloseDraft(tree, current, todo));
    },
    toggleAllReviewDrafts: (tree: BotTodoTree) => {
      setDrafts((current) => toggleAllReviewBotTodoCloseDrafts(tree, current));
    },
    discardDrafts: () => {
      setDrafts((current) => (current.size > 0 ? new Set<string>() : current));
    },
  };
}

/**
 * Sends all staged review to-do closes on mobile in one batched `[t3-todos v1]` message.
 * Reverts optimistic state and restores the staged selection if sending fails, returning the error text.
 */
export async function sendMobileBotTodoCloseDrafts(input: {
  readonly botRef: ScopedThreadRef;
  readonly todos: BotTodoTree;
  readonly rawTodos: BotTodoTree | null;
}): Promise<string | null> {
  const result = await mobileBotTodoCloser.sendDrafts({
    botRef: input.botRef,
    tree: input.todos,
    ...(input.rawTodos === null ? {} : { reviewIdsInFile: reviewBotTodoIds(input.rawTodos) }),
  });
  if (result._tag !== "failure") return null;
  const m = await getMessages();
  const title =
    result.closedIds.length > 1
      ? m(msg("Could not close the to-dos."))
      : m(msg("Could not close the to-do."));
  const detail = errorDisplayMessage(result.error, m);
  Dialog.alert(title, detail ?? m(msg("Try again.")));
  return detail === null ? title : `${title} ${detail}`;
}
