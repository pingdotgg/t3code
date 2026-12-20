import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  BOT_TODO_FILE,
  applyPendingBotTodoCloses,
  applyPendingBotTodoDeletes,
  botTodoPendingClosesAtom,
  botTodoPendingDeletesAtom,
  countReviewBotTodos,
  createBotTodoCloser,
  parseBotTodoTree,
  reviewBotTodoIds,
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

/**
 * Optimistically closes review to-dos as done on mobile and queues a `[t3-todos v1]` message for
 * the bot's hook. Reverts and alerts the user if sending fails, returning the inline error text.
 */
export async function closeMobileBotTodos(input: {
  readonly botRef: ScopedThreadRef;
  readonly todoIds: ReadonlyArray<string>;
  readonly rawTodos: BotTodoTree | null;
}): Promise<string | null> {
  const result = await mobileBotTodoCloser.close({
    botRef: input.botRef,
    todoIds: input.todoIds,
    ...(input.rawTodos === null ? {} : { reviewIdsInFile: reviewBotTodoIds(input.rawTodos) }),
  });
  if (result._tag !== "failure") return null;
  const m = await getMessages();
  const title =
    input.todoIds.length > 1
      ? m(msg("Could not close the to-dos."))
      : m(msg("Could not close the to-do."));
  const detail = errorDisplayMessage(result.error, m);
  Dialog.alert(title, detail ?? m(msg("Try again.")));
  return detail === null ? title : `${title} ${detail}`;
}
