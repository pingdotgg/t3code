import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  botTodoOpenDescendantCount,
  collectBotTodosToDelete,
  createBotTodoDeleteBatcher,
  openBotTodoIds,
  type BotTodo,
  type BotTodoTree,
} from "@t3tools/client-runtime/state/bot-work";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { getMessages, msg, part, plural } from "gt-react-native";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";

const mobileBotTodoDeleteBatcher = createBotTodoDeleteBatcher({
  registry: appAtomRegistry,
  readShell: readThreadShell,
  readQueuedRuns: (ref) =>
    appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref))?.queuedRuns ?? [],
  startTurn: (args) =>
    runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, args, {
      label: "notify deleted bot to-dos",
      reportFailure: false,
    }),
  editQueuedRun: (args) =>
    runAtomCommand(appAtomRegistry, threadEnvironment.editQueuedRun, args, {
      label: "update queued deleted bot to-dos",
      reportFailure: false,
    }),
  newMessageId: () => MessageId.make(uuidv4()),
});

let appStateBound = false;
function ensureBackgroundFlush() {
  if (appStateBound) return;
  appStateBound = true;
  AppState.addEventListener("change", (nextState) => {
    if (nextState !== "active") void mobileBotTodoDeleteBatcher.flushNow();
  });
}

/** Deletes an open bot to-do from mobile, confirming only when it has open sub-to-dos. */
export function requestMobileBotTodoDelete(input: {
  readonly botRef: ScopedThreadRef;
  readonly todo: BotTodo;
  readonly rawTodos: BotTodoTree | null;
}): void {
  const items = collectBotTodosToDelete(input.todo);
  if (items.length === 0) return;

  const commit = () => {
    ensureBackgroundFlush();
    mobileBotTodoDeleteBatcher.enqueue({
      botRef: input.botRef,
      items,
      ...(input.rawTodos === null ? {} : { openIdsInFile: openBotTodoIds(input.rawTodos) }),
      onFailure: (error) => {
        void getMessages().then((m) => {
          Dialog.alert(
            m(msg("Could not delete to-do")),
            errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          );
        });
      },
    });
  };

  const childCount = botTodoOpenDescendantCount(input.todo);
  if (childCount === 0) {
    commit();
    return;
  }

  void getMessages().then((m) => {
    void Dialog.confirm({
      title: m(msg`Delete “${{ title: input.todo.title }}” and its sub-to-dos?`),
      message: m(
        msg`${plural(
          { count: childCount },
          {
            one: part`${{ count: childCount }} sub-to-do under it will also be deleted.`,
            other: part`${{ count: childCount }} sub-to-dos under it will also be deleted.`,
          },
        )}`,
      ),
      confirmText: m(msg({ context: "verb, delete the to-do" })`Delete`),
      destructive: true,
      onConfirm: commit,
    });
  });
}
