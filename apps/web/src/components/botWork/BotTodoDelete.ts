import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  botTodoOpenDescendantCount,
  collectBotTodosToDelete,
  createBotTodoDeleteBatcher,
  openBotTodoIds,
  type BotTodo,
  type BotTodoTree,
} from "@t3tools/client-runtime/state/bot-work";
import { runAtomCommand, settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { getMessages, msg, part, plural } from "gt-react";

import { newMessageId } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";

const webBotTodoDeleteBatcher = createBotTodoDeleteBatcher({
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
  newMessageId,
});

let pageHideBound = false;
function ensurePageHideFlush() {
  if (pageHideBound || typeof window === "undefined") return;
  pageHideBound = true;
  window.addEventListener("pagehide", () => {
    void webBotTodoDeleteBatcher.flushNow();
  });
}

/** Shows the context menu for an open bot to-do and queues deletion (confirming only when it has open sub-to-dos). */
export async function openBotTodoContextMenu(input: {
  readonly botRef: ScopedThreadRef;
  readonly todo: BotTodo;
  readonly rawTodos: BotTodoTree | null;
  readonly canDelete: boolean;
  readonly position: { readonly x: number; readonly y: number };
  readonly source: ContextMenuSource;
}): Promise<void> {
  const api = readLocalApi();
  if (!api) return;
  const m = await getMessages();
  const clicked = await settlePromise(() =>
    api.contextMenu.show(
      [
        {
          id: "delete",
          label: m(msg({ context: "verb, delete the to-do" })`Delete`),
          icon: "trash",
          destructive: true,
          disabled: !input.canDelete,
        },
      ],
      input.position,
      input.source,
    ),
  );
  if (clicked._tag === "Failure" || clicked.value !== "delete" || !input.canDelete) return;
  const items = collectBotTodosToDelete(input.todo);
  if (items.length === 0) return;
  const childCount = botTodoOpenDescendantCount(input.todo);
  if (childCount > 0) {
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        [
          m(msg`Delete “${{ title: input.todo.title }}” and its sub-to-dos?`),
          m(
            msg`${plural(
              { count: childCount },
              {
                one: part`${{ count: childCount }} sub-to-do under it will also be deleted.`,
                other: part`${{ count: childCount }} sub-to-dos under it will also be deleted.`,
              },
            )}`,
          ),
        ].join("\n"),
        { variant: "destructive" },
      ),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;
  }
  ensurePageHideFlush();
  webBotTodoDeleteBatcher.enqueue({
    botRef: input.botRef,
    items,
    ...(input.rawTodos === null ? {} : { openIdsInFile: openBotTodoIds(input.rawTodos) }),
    onFailure: (error) => {
      void getMessages().then((resolve) => {
        toastManager.add({
          type: "error",
          title: resolve(msg("Could not delete to-do")),
          description: thrownErrorMessage(error, resolve) ?? resolve(msg("An error occurred.")),
        });
      });
    },
  });
}
