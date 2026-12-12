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
  if (await fillOrAskToReplaceDraft(ref, prompt.text, notice)) showPromptLinkNotice(notice);
}

/** Puts a linked prompt in the thread's draft, asking first when it holds other work; false if it asked. */
export async function fillOrAskToReplaceDraft(
  ref: ScopedThreadRef,
  text: string,
  message: string,
): Promise<boolean> {
  const draftKey = `${ref.environmentId}:${ref.threadId}`;
  const action = linkedThreadDraftAction(
    readComposerDraft(draftKey).text,
    text,
    readDraftAttachments(draftKey).length > 0,
  );
  if (action === "fill") replaceDraftWithPrompt(ref, draftKey, text);
  if (action !== "ask") return true;
  const index = await showAlert(m(msg("Linked prompt ready. Replace draft?")), message, [
    { title: m(msg("Keep mine")), style: "cancel" },
    { title: m(msg({ context: "verb, replaces the draft" })`Replace`), style: "default" },
  ]);
  if (index === 1) replaceDraftWithPrompt(ref, draftKey, text);
  return false;
}

export function copyPromptLink(prompt: string): void {
  copyText(buildNewThreadLink({ prompt }));
}
