import type { ScopedThreadRef } from "@t3tools/contracts";
import { buildNewThreadLink, type LinkedPrompt } from "@t3tools/shared/promptLinks";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { clearDraftAttachments, readDraftAttachments } from "../../state/composerAttachments.ts";
import {
  clearComposerDraft,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { activeComposerDraftKey } from "../../state/threadRun.ts";
import { alert, copyText, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { linkedThreadDraftAction } from "./prompt-link-model.ts";

export function showPromptLinkNotice(notice: string): void {
  alert(m(msg("Prompt from a link")), notice);
}

function replaceDraftWithPrompt(ref: ScopedThreadRef, draftKey: string, text: string): void {
  clearDraftAttachments(draftKey, ref.environmentId);
  clearComposerDraft(draftKey);
  queueComposerDraft(ref, text);
}

export async function applyLinkedPromptToThreadDraft(
  ref: ScopedThreadRef,
  prompt: LinkedPrompt,
  notice: string,
): Promise<void> {
  try {
    await waitForComposerDraftsLoaded();
  } catch {
    alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
  for (;;) {
    const draftKey = activeComposerDraftKey(ref);
    const action = linkedThreadDraftAction(
      readComposerDraft(draftKey).text,
      prompt.text,
      readDraftAttachments(draftKey).length > 0,
    );
    if (action !== "ask") {
      if (action === "fill") replaceDraftWithPrompt(ref, draftKey, prompt.text);
      showPromptLinkNotice(notice);
      return;
    }
    const index = await showAlert(m(msg("Linked prompt ready. Replace draft?")), notice, [
      { title: m(msg("Keep mine")), style: "cancel" },
      { title: m(msg({ context: "verb, replaces the draft" })`Replace`), style: "default" },
    ]);
    if (index !== 1) return;
    // A queued edit may have opened or closed while the question was up; ask about that draft.
    if (activeComposerDraftKey(ref) !== draftKey) continue;
    replaceDraftWithPrompt(ref, draftKey, prompt.text);
    return;
  }
}

export function copyPromptLink(prompt: string): void {
  copyText(buildNewThreadLink({ prompt }));
}
