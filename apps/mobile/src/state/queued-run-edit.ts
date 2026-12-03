import type {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
} from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  restoreMessageAttachmentReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";

import { importComposerContextClipboard } from "../lib/composerContextClipboard";
import { startComposerDraftOperation } from "./composerDraftOperations";
import {
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  insertComposerDraftText,
  setComposerContextImporting,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/**
 * Puts a queued message the user took out of the queue back in its thread's composer, after
 * anything already drafted there. Its context is pasted as if copied, which restores its chips and
 * attachments. `contextLost` is true when only the text, with chip labels, could be restored.
 */
export async function restoreQueuedMessageToDraft(input: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection: ModelSelection | undefined;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
}): Promise<{ readonly contextLost: boolean; readonly failedAttachments: number }> {
  const { threadKey } = input;
  if (input.modelSelection) {
    updateComposerDraftSettings(threadKey, { modelSelection: input.modelSelection });
  }
  const restored = restoreMessageAttachmentReferences(
    input.text,
    input.context?.records ?? [],
    input.attachments,
  );
  const message = isAttachmentOnlyBootstrapPrompt(input.text)
    ? restored.text
    : restoreTrailingTokenSpace(restored.text, (text) => [
        ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        ...collectComposerModelMentions(text).filter((mention) =>
          /\s/u.test(text[mention.end] ?? ""),
        ),
      ]);
  const drafted = getComposerDraftSnapshot(threadKey);
  const text = drafted.text.trim().length > 0 ? `\n\n${message}` : message;
  const atEnd = () => {
    const current = getComposerDraftSnapshot(threadKey).text;
    return { text: current, start: current.length, end: current.length };
  };
  const insertPlain = () =>
    insertComposerDraftText(
      threadKey,
      replaceComposerContextReferences(text, (reference) => reference.label),
      atEnd(),
    );
  const fragment =
    restored.records.length > 0
      ? encodeComposerContextFragment({
          version: 1,
          source: { environmentId: input.environmentId, messageId: input.messageId },
          records: restored.records,
        })
      : null;
  if (fragment === null) {
    insertPlain();
    return { contextLost: input.context !== undefined, failedAttachments: 0 };
  }

  const operation = startComposerDraftOperation(threadKey);
  setComposerContextImporting(threadKey, true);
  try {
    const imported = await importComposerContextClipboard(
      { text, fragment, html: "" },
      drafted.attachments.length,
      operation.signal,
      drafted.context?.records.length ?? 0,
      input.environmentId,
      input.linkedEnvironments,
    ).catch(() => null);
    // The message is out of the queue, so its text must land even when its context cannot.
    if (imported === null || !insertComposerDraftContext(threadKey, imported, atEnd())) {
      insertPlain();
      return { contextLost: true, failedAttachments: 0 };
    }
    return { contextLost: false, failedAttachments: imported.failures.length };
  } finally {
    operation.finish();
    setComposerContextImporting(threadKey, false);
  }
}
