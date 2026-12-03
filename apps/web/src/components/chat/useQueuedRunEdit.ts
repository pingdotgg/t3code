import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  restoreMessageAttachmentReferences,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import type { RefObject } from "react";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  isResponseContextRecord,
  resolveUserMessageContext,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";

/**
 * Editing a queued message takes it out of the queue and puts it back in the composer, so it
 * cannot start while the user is still changing it. Sending it again queues it at the end.
 */
export function useQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
}) {
  const {
    environmentId,
    threadDraftTarget,
    activeThreadId,
    serverProjection,
    composerRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
  } = input;
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun, {
    reportFailure: false,
  });

  return useStableCallback(async (request: EditQueuedRunRequest) => {
    const message = serverProjection?.messages.find((message) => message.id === request.messageId);
    // Without its message the queue only knows a placeholder, which must not replace the input.
    if (activeThreadId === null || message === undefined) return;
    const run = serverProjection?.runs.find((run) => run.id === request.runId);
    // Cancel first: if the run already started, its text must not also land in the composer.
    const result = await cancelQueuedRun({
      environmentId,
      input: { threadId: activeThreadId, runId: request.runId },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "warning",
        title: m(msg("Could not edit the queued message")),
        description: m(msg("It may have already been sent.")),
      });
      return;
    }

    const resolved = resolveUserMessageContext({ text: request.text, context: message.context });
    const { text, records } = restoreMessageAttachmentReferences(
      resolved.text,
      resolved.records,
      request.attachments,
    );
    // A reply shows above the composer, not as a chip in the text.
    const referenced = new Set(collectInlineContextIds(text));
    const reply = records
      .filter(isResponseContextRecord)
      .find((record) => referenced.has(record.contextId));
    const prompt = restoreTrailingTokenSpace(
      reply ? removeInlineContextReference(text, reply.contextId).prompt : text,
      collectComposerPromptInlineTokens,
    );
    const store = useComposerDraftStore.getState();
    if (reply) store.setReplyTo(threadDraftTarget, reply);
    if (run && message.followsThreadSelection !== true) {
      store.setModelSelection(threadDraftTarget, run.modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    const draftPrompt = store.getComposerDraft(threadDraftTarget)?.prompt ?? "";
    const pasted = draftPrompt.trim().length > 0 ? `\n\n${prompt}` : prompt;
    // The composer is reused across threads, so after a switch it would paste into the wrong one.
    const onThread = currentRouteThreadKeyRef.current === routeThreadKey;
    // Pasting the message as if copied restores its attachments and context chips.
    const inserted =
      onThread &&
      composerRef.current?.insertTextAtEnd(pasted, {
        draftOnly: true,
        clipboardPaste: {
          text: pasted,
          context: {
            version: 1,
            source: { environmentId, threadId: activeThreadId, messageId: request.messageId },
            records,
          },
        },
      });
    if (!inserted) {
      store.setPrompt(
        threadDraftTarget,
        draftPrompt + replaceComposerContextReferences(pasted, (reference) => reference.label),
      );
      if (records.length > 0) {
        toastManager.add({
          type: "warning",
          title: m(msg("Some context was not restored")),
          description: m(msg("Its chips are plain text in the message.")),
        });
      }
    }
  });
}
