import { useAtomValue } from "@effect/atom-react";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages } from "gt-react";
import { use, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useComposerHandleContext } from "../../composerHandleContext";
import { assetEnvironment } from "../../state/assets";
import { useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import type { ChatMessage } from "../../types";
import { isResponseContextRecord } from "../../lib/composerContextRecords";
import { prepareRevertedMessageAttachments } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { restoreMessageToDraft } from "./chatViewSend";
import { EditInComposerButton, RemoveButton, SendNowButton } from "./MessageActionButtons";
import { TimelineRowCtx } from "./timelineRowContext";
import { unreadSteerCanBeControlled } from "./TimelineUserMessageRow.logic";
import { isEditingQueuedRun } from "./useQueuedRunEdit";

/** Send now, Edit and Remove for a steer the agent has not read yet, where its provider allows. */
export function UnreadSteerActions({
  item,
  message,
}: {
  readonly item: OrchestrationV2TurnItem | undefined;
  readonly message: ChatMessage;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const composerHandleRef = useComposerHandleContext();
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  // Mounted only under an unread steer, so few rows follow the thread's sessions.
  const projection = useQuietThreadProjection(ctx.threadRef)?.projection ?? null;
  const control = useAtomCommand(orchestrationEnvironment.controlUnreadSteer);
  const permitted = useAtomValue(
    orchestrationEnvironment.controlUnreadSteer.permissionAtom(ctx.activeThreadEnvironmentId),
  );
  const [busy, setBusy] = useState(false);
  if (
    !permitted ||
    !ctx.canOperateThread ||
    ctx.threadRef === null ||
    item?.type !== "user_message" ||
    !unreadSteerCanBeControlled(projection, item)
  ) {
    return null;
  }
  const environmentId = ctx.activeThreadEnvironmentId;
  const threadRef = ctx.threadRef;
  const threadId = threadRef.threadId;
  const messageId = item.messageId;

  const showError = (title: string, description?: string) =>
    toastManager.add({ type: "error", title, ...(description ? { description } : {}) });

  // `lost` means the reply never came back, so the steer may or may not have been taken back.
  const controlSteer = async (action: "withdraw" | "send_now") => {
    const result = await control({ environmentId, input: { threadId, messageId, action } });
    if (result._tag === "Success") {
      if (result.value.outcome === "already_read") {
        toastManager.add({ type: "info", title: gt`The agent already read this steer.` });
      }
      return result.value.outcome;
    }
    if (isAtomCommandOutcomeUnknown(result)) return "lost" as const;
    if (!isAtomCommandInterrupted(result)) {
      showError(
        gt`Could not change the steer`,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      );
    }
    return null;
  };

  // One action at a time: the whole Edit, attachment download included, holds the row.
  const exclusive = (task: () => Promise<unknown>) => async () => {
    if (busy) return;
    setBusy(true);
    await task().finally(() => setBusy(false));
  };

  // Everything that can fail runs before the withdrawal, so a failure leaves the steer in place.
  const edit = async () => {
    // A steer restored behind a queued message's edit draft could replace that edit later.
    if (isEditingQueuedRun(threadRef)) {
      return showError(gt`Finish editing the queued message first.`);
    }
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const reply = message.context?.records.find(isResponseContextRecord);
    if (reply && draft?.replyTo != null && draft.replyTo.contextId !== reply.contextId) {
      return showError(gt`Remove the reply from the composer first.`);
    }
    let files: File[] = [];
    if (message.attachments !== undefined && message.attachments.length > 0) {
      const connection = readPreparedConnection(environmentId);
      if (!connection) return showError(gt`The selected environment is not connected.`);
      // Like "Edit from here": its attachments come back as local files for the composer.
      try {
        files = await prepareRevertedMessageAttachments({
          message,
          environmentId,
          httpBaseUrl: connection.httpBaseUrl,
          createAssetUrl,
        });
      } catch (error) {
        return showError(thrownErrorMessage(error, m) ?? String(error));
      }
      const current = useComposerDraftStore.getState().getComposerDraft(threadRef);
      if (
        (current?.images.length ?? 0) + (current?.files.length ?? 0) + files.length >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
      ) {
        return showError(
          m(
            msg`A message can have at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
          ),
        );
      }
    }
    const outcome = await controlSteer("withdraw");
    if (outcome !== "withdrawn" && outcome !== "lost") return;
    const { prompt, unrestoredNames } = restoreMessageToDraft({
      message,
      draftTarget: threadRef,
      threadId,
      files,
    });
    composerHandleRef?.current?.resetCursorState({ prompt, cursor: prompt.length });
    if (outcome === "lost") {
      toastManager.add({
        type: "warning",
        title: gt`The connection dropped while taking the steer back`,
        description: gt`It may still reach the agent. Check the thread before you send this draft.`,
      });
    }
    // Something added to the composer while the steer was taken back can fill the last slots.
    if (unrestoredNames.length > 0) {
      showError(
        m(
          msg`${{ names: unrestoredNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
  };

  return (
    <span className="flex items-center" data-unread-steer-actions="">
      <SendNowButton
        label={gt`Stop what the agent is doing and have it read this now`}
        disabled={busy}
        data-unread-steer-action="send-now"
        onClick={() => void exclusive(() => controlSteer("send_now"))()}
      />
      <EditInComposerButton
        label={gt`Edit in the composer`}
        aria-label={gt`Edit steer`}
        disabled={busy}
        data-unread-steer-action="edit"
        onClick={() => void exclusive(edit)()}
      />
      <RemoveButton
        label={gt`Remove before the agent reads it`}
        aria-label={gt`Remove steer`}
        disabled={busy}
        data-unread-steer-action="remove"
        onClick={() => void exclusive(() => controlSteer("withdraw"))()}
      />
    </span>
  );
}
