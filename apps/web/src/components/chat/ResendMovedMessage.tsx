import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  threadMoveResendIds,
  threadMoveUserMessageId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Sends again the message a move carried, when it landed here but could not start: once a
 * working model is picked in the composer, the same message, attachments and context go as a
 * new turn on it.
 */
export function ResendMovedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const projection = useQuietThreadProjection({
    environmentId: props.environmentId,
    threadId: props.threadId,
  })?.projection;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const mayStart = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const composer = useComposerHandleContext();
  const threadRef = { environmentId: props.environmentId, threadId: props.threadId };
  // The model that failed is the thread's; a fix waits in the composer as its pick.
  const draftRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(threadRef)?.runtimeMode ?? null,
  );
  const draftInteractionMode = useComposerDraftStore(
    (store) => store.getComposerDraft(threadRef)?.interactionMode ?? null,
  );
  const [sending, setSending] = useState(false);
  const messageId = threadMoveUserMessageId(props.threadId);
  const message = projection?.messages.find((candidate) => candidate.id === messageId);
  const thread = projection?.thread;
  // Sent once already: a later turn ran, so there is nothing left to send.
  const sent = projection?.runs.some((run) => run.status !== "queued") ?? false;
  if (message === undefined || thread === undefined || sent || !mayStart) return null;
  return (
    <div className="ms-7 pb-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={sending}
        onClick={() => {
          setSending(true);
          const modelSelection =
            composer?.current?.getSendContext().selectedModelSelection ?? thread.modelSelection;
          const resend = threadMoveResendIds(props.threadId, modelSelection);
          void startTurn({
            environmentId: props.environmentId,
            input: {
              threadId: props.threadId,
              commandId: resend.commandId,
              message: {
                messageId: resend.messageId,
                role: "user",
                text: message.text,
                attachments: message.attachments,
                ...(message.context === undefined ? {} : { context: message.context }),
              },
              modelSelection,
              runtimeMode: draftRuntimeMode ?? thread.runtimeMode,
              interactionMode: draftInteractionMode ?? thread.interactionMode,
            },
          }).then((result) => {
            setSending(false);
            if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Message not sent`,
                ...(error instanceof Error ? { description: error.message } : {}),
              }),
            );
          });
        }}
      >
        <RotateCcwIcon aria-hidden />
        <T>Send again</T>
      </Button>
    </div>
  );
}
