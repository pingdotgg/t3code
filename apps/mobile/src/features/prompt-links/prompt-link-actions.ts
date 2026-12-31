import * as Dialog from "../../components/ui/Dialog";
import { buildNewThreadLink, type LinkedPrompt } from "@t3tools/shared/promptLinks";
import { getMessages, msg, type M } from "gt-react-native";

import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerDraftSnapshot,
  replaceComposerDraftAttachments,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { linkedThreadDraftAction, promptLinkNotice } from "./prompt-link-model";

export function showPromptLinkNotice(m: M, notice: string): void {
  Dialog.alert(m(msg("Prompt from a link")), notice);
}

function replaceDraftWithPrompt(draftKey: string, text: string): void {
  replaceComposerDraftAttachments(draftKey, []);
  setComposerDraftText(draftKey, text);
}

export async function applyLinkedPromptToThreadDraft(
  draftKey: string,
  prompt: LinkedPrompt,
  signal?: AbortSignal,
): Promise<void> {
  const m = await getMessages();
  if (signal?.aborted) return;
  try {
    await waitForComposerDraftsLoaded();
  } catch {
    if (signal?.aborted) return;
    Dialog.alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
  if (signal?.aborted) return;
  const notice = promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }, m);
  const draft = getComposerDraftSnapshot(draftKey);
  const action = linkedThreadDraftAction(draft.text, prompt.text, draft.attachments.length > 0);
  if (action !== "ask") {
    if (action === "fill") replaceDraftWithPrompt(draftKey, prompt.text);
    showPromptLinkNotice(m, notice);
    return;
  }
  Dialog.alert(m(msg("Linked prompt ready. Replace draft?")), notice, [
    { text: m(msg("Keep mine")), style: "cancel" },
    {
      text: m(msg({ context: "verb, replaces the draft" })`Replace`),
      onPress: () => {
        if (signal?.aborted) return;
        // A voice note belongs to the replaced draft; dictation still goes into the new text.
        const { session } = appAtomRegistry.get(voiceInputAtom);
        if (session.getSnapshot().rawAudio) session.cancel(draftKey);
        replaceDraftWithPrompt(draftKey, prompt.text);
      },
    },
  ]);
}

export async function copyPromptLink(prompt: string): Promise<void> {
  const m = await getMessages();
  if (!(await tryCopyTextWithHaptic(buildNewThreadLink({ prompt }), { target: "prompt link" }))) {
    Dialog.alert(m(msg("Could not copy")), m(msg("Try again.")));
  }
}
