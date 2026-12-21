import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { msg } from "gt-react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { discardComposerDraftContent } from "~/lib/discardComposerDraft";

import { hasPendingKeys } from "../chat/pendingKeys";
import { countPreparingComposerImages } from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";

export function warnAboutHiddenCharacters(prompt: LinkedPrompt): void {
  if (prompt.hiddenCharacters === 0) return;
  toastManager.add({
    type: "warning",
    title: m(msg("This prompt had hidden characters, it may be malicious")),
    description: m(
      msg(
        "{count, plural, one {AgentVela removed {count} hidden character. Read the prompt before you send it.} other {AgentVela removed {count} hidden characters. Read the prompt before you send it.}}",
        { count: prompt.hiddenCharacters },
      ),
    ),
    timeout: 0,
  });
}

export function placeLinkedPrompt(
  target: ComposerThreadTarget,
  prompt: LinkedPrompt,
  notes: ReadonlyArray<string> = [],
): void {
  warnAboutHiddenCharacters(prompt);
  const place = () => {
    useComposerDraftStore.getState().setPrompt(target, prompt.text);
    toastManager.add({
      type: "info",
      title: m(msg("Prompt added from a link")),
      description: [m(msg("Read it before you send.")), ...notes].join(" "),
    });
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
