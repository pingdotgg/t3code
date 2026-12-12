import type { ScopedThreadRef } from "@t3tools/contracts";
import { buildNewThreadLink, type LinkedPrompt } from "@t3tools/shared/promptLinks";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { alert, copyText, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { linkedThreadDraftAction } from "./prompt-link-model.ts";

export function showPromptLinkNotice(notice: string): void {
  alert(m(msg("Prompt from a link")), notice);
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

/** Puts a linked prompt in the thread's draft, asking first when it holds other text; false if it asked. */
export async function fillOrAskToReplaceDraft(
  ref: ScopedThreadRef,
  text: string,
  message: string,
): Promise<boolean> {
  const action = linkedThreadDraftAction(
    readComposerDraft(`${ref.environmentId}:${ref.threadId}`).text,
    text,
  );
  if (action === "fill") queueComposerDraft(ref, text);
  if (action !== "ask") return true;
  const index = await showAlert(m(msg("Linked prompt ready. Replace draft?")), message, [
    { title: m(msg("Keep mine")), style: "cancel" },
    { title: m(msg({ context: "verb, replaces the draft" })`Replace`), style: "default" },
  ]);
  if (index === 1) queueComposerDraft(ref, text);
  return false;
}

export function copyPromptLink(prompt: string): void {
  copyText(buildNewThreadLink({ prompt }));
}
