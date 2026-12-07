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
  const draftKey = `${ref.environmentId}:${ref.threadId}`;
  const action = linkedThreadDraftAction(readComposerDraft(draftKey).text, prompt.text);
  if (action !== "ask") {
    if (action === "fill") queueComposerDraft(ref, prompt.text);
    showPromptLinkNotice(notice);
    return;
  }
  const index = await showAlert(m(msg("Linked prompt ready. Replace draft?")), notice, [
    { title: m(msg("Keep mine")), style: "cancel" },
    { title: m(msg({ context: "verb, replaces the draft" })`Replace`), style: "default" },
  ]);
  if (index === 1) queueComposerDraft(ref, prompt.text);
}

export function copyPromptLink(prompt: string): void {
  copyText(buildNewThreadLink({ prompt }));
}
