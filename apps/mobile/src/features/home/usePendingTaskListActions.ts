import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { useMessages, msg } from "gt-react-native";
import { useCallback } from "react";

import { removeThreadOutboxMessage } from "../../state/thread-outbox-removal";
import { clearComposerDraftContent } from "../../state/use-composer-drafts";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "../../state/use-thread-outbox";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { withThreadDismissal } from "./thread-dismissal";

// A repeated Delete tap would read the first confirmation's hold as an editor's and drop it.
const deletingMessageIds = new Set<string>();

export function usePendingTaskListActions(
  selectThreadRoute: (params: ReactNavigation.RootParamList["Thread"]) => void,
): {
  readonly openPendingTask: (pendingTask: PendingNewTask) => void;
  readonly confirmDeletePendingTask: (pendingTask: PendingNewTask) => void;
} {
  const m = useMessages();
  const openPendingTask = useCallback(
    (pendingTask: PendingNewTask) => {
      selectThreadRoute(
        pendingTask.kind === "pending"
          ? {
              environmentId: String(pendingTask.environmentId),
              threadId: String(pendingTask.message.threadId),
            }
          : {
              draft: {
                environmentId: String(pendingTask.environmentId),
                projectId: String(pendingTask.projectId),
                draftId: pendingTask.draftKey,
              },
            },
      );
    },
    [selectThreadRoute],
  );

  const confirmDeletePendingTask = useCallback(
    (pendingTask: PendingNewTask) => {
      if (pendingTask.kind === "draft") {
        Dialog.alert(
          m(msg("Discard draft?")),
          m(msg`“${{ title: pendingTask.title }}” will be removed.`),
          [
            { text: m(msg("Cancel")), style: "cancel" },
            {
              text: m(msg({ context: "verb, discards a draft" })`Discard`),
              style: "destructive",
              onPress: () => {
                appAtomRegistry.get(voiceInputAtom).session.cancel(pendingTask.draftKey);
                void withThreadDismissal(
                  pendingTask.key,
                  async () =>
                    clearComposerDraftContent(pendingTask.draftKey, {
                      clearModelSelection: true,
                      clearWorkspaceSelection: true,
                    }),
                  () => true,
                );
              },
            },
          ],
        );
        return;
      }
      // Hold delivery while the confirmation is open so a reconnect cannot send the task the
      // user is deleting. Keep an editor's hold unless removal succeeds.
      const messageId = pendingTask.message.messageId;
      if (deletingMessageIds.has(messageId)) return;
      deletingMessageIds.add(messageId);
      const heldByEditor = appAtomRegistry.get(editingQueuedMessageIdsAtom)[messageId];
      holdEditingQueuedMessage(messageId);
      const releaseUnlessEditing = () => {
        deletingMessageIds.delete(messageId);
        if (!heldByEditor) releaseEditingQueuedMessage(messageId);
      };
      Dialog.confirm({
        title: m(msg("Delete pending task?")),
        message: m(
          msg`“${{ title: pendingTask.title }}” has not been sent yet and will be removed from the outbox.`,
        ),
        confirmText: m(msg({ context: "verb, deletes a pending task" })`Delete`),
        destructive: true,
        onCancel: releaseUnlessEditing,
        onConfirm: () => {
          // The editor can release the shared hold mid-animation; remove edited tasks at once.
          const remove = () => removeThreadOutboxMessage(pendingTask.message);
          void (
            heldByEditor
              ? remove()
              : withThreadDismissal(pendingTask.key, remove, (removed) => removed)
          )
            .then((removed) => {
              if (!removed) return releaseUnlessEditing();
              deletingMessageIds.delete(messageId);
              releaseEditingQueuedMessage(messageId);
            })
            .catch((error) => {
              releaseUnlessEditing();
              Dialog.alert(
                m(msg("Could not delete pending task")),
                error instanceof Error
                  ? (errorDisplayMessage(error, m) ?? error.message)
                  : m(msg("The pending task could not be removed.")),
              );
            });
        },
      });
    },
    [m],
  );

  return { openPendingTask, confirmDeletePendingTask };
}
