import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { type M, mSource, msg, plural, part } from "gt-react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { discardComposerDraftContent } from "~/lib/discardComposerDraft";

import { hasPendingKeys } from "../chat/pendingKeys";
import { countPreparingComposerImages } from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";

export function warnAboutHiddenCharacters(prompt: LinkedPrompt, m: M): void {
  if (prompt.hiddenCharacters === 0) return;
  toastManager.add({
    type: "warning",
    title: m(msg("This prompt had hidden characters, it may be malicious")),
    description: m(
      msg`${plural(
        { count: prompt.hiddenCharacters },
        {
          one: part`T3 Code removed ${{ count: prompt.hiddenCharacters }} hidden character. Read the prompt before you send it.`,
          other: part`T3 Code removed ${{ count: prompt.hiddenCharacters }} hidden characters. Read the prompt before you send it.`,
        },
      )}`,
    ),
    timeout: 0,
  });
}

export function showLinkedPromptNotice(m: M, notes: ReadonlyArray<string> = []) {
  toastManager.add({
    type: "info",
    title: m(msg("Prompt added from a link")),
    description: [m(msg("Read it before you send.")), ...notes].join(" "),
  });
}

export function placeLinkedPrompt(
  target: ComposerThreadTarget,
  prompt: LinkedPrompt,
  notes: ReadonlyArray<string> = [],
  m: M = mSource,
): void {
  warnAboutHiddenCharacters(prompt, m);
  const place = () => {
    useComposerDraftStore.getState().setPrompt(target, prompt.text);
    showLinkedPromptNotice(m, notes);
  };
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  const existing = draft?.prompt ?? "";
  // Same keys discardComposerDraftContent cancels: the composer may key them by the draft id.
  const draftKey = resolveComposerDraftKey(store, target);
  const targetKey = composerTargetKey(target);
  const preparingImages =
    countPreparingComposerImages(targetKey) +
    (draftKey === null ? 0 : countPreparingComposerImages(draftKey));
  const pendingKeys = hasPendingKeys(targetKey) || (draftKey !== null && hasPendingKeys(draftKey));
  if (
    (existing.trim().length === 0 || existing === prompt.text) &&
    !composerDraftHasUserContent(draft && { ...draft, prompt: "" }) &&
    preparingImages === 0 &&
    !pendingKeys
  ) {
    place();
    return;
  }
  const id = toastManager.add({
    type: "info",
    title: m(msg("Linked prompt ready")),
    // A new draft keeps its reserved thread ID when the user changes machines.
    data:
      typeof target === "string"
        ? { threadId: store.getDraftSession(target)?.threadId ?? null }
        : { threadRef: target },
    description: m(msg("This thread already has a draft. Replace it with the linked prompt?")),
    timeout: 0,
    actionProps: {
      children: m(msg("Replace draft")),
      onClick: () => {
        toastManager.close(id);
        discardComposerDraftContent(target);
        place();
      },
    },
  });
}
