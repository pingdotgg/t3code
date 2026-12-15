import { useAtomValue } from "@effect/atom-react";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { use, useState } from "react";

import { useComposerHandleContext } from "../../composerHandleContext";
import { assetEnvironment } from "../../state/assets";
import { useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import type { ChatMessage } from "../../types";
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

  // A failure toasts through the command; a steer read meanwhile simply stays in the turn.
  const run = async (action: "withdraw" | "send_now") => {
    setBusy(true);
    const result = await control({ environmentId, input: { threadId, messageId, action } });
    setBusy(false);
    return result._tag === "Success" ? result.value.outcome : null;
  };

  const edit = async () => {
    if ((await run("withdraw")) !== "withdrawn") return;
    // Like "Edit from here": its attachments come back as local files for the composer.
    const connection = readPreparedConnection(environmentId);
    const files =
      message.attachments === undefined || message.attachments.length === 0 || !connection
        ? []
        : await prepareRevertedMessageAttachments({
            message,
            environmentId,
            httpBaseUrl: connection.httpBaseUrl,
            createAssetUrl,
          }).catch((error: unknown) => {
            toastManager.add({
              type: "error",
              title: thrownErrorMessage(error, m) ?? String(error),
            });
            return [];
          });
    const prompt = restoreMessageToDraft({ message, draftTarget: threadRef, threadId, files });
    // The thread's draft is behind a queued message's edit draft until that edit ends.
    if (!isEditingQueuedRun(threadRef)) {
      composerHandleRef?.current?.resetCursorState({ prompt, cursor: prompt.length });
    }
  };

  return (
    <span className="flex items-center" data-unread-steer-actions="">
      <SendNowButton
        label={gt`Stop what the agent is doing and have it read this now`}
        disabled={busy}
        data-unread-steer-action="send-now"
        onClick={() => void run("send_now")}
      />
      <EditInComposerButton
        label={gt`Edit in the composer`}
        aria-label={gt`Edit steer`}
        disabled={busy}
        data-unread-steer-action="edit"
        onClick={() => void edit()}
      />
      <RemoveButton
        label={gt`Remove before the agent reads it`}
        aria-label={gt`Remove steer`}
        disabled={busy}
        data-unread-steer-action="remove"
        onClick={() => void run("withdraw")}
      />
    </span>
  );
}
