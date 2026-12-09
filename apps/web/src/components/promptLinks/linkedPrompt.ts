import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { msg, plural, part } from "gt-react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { discardComposerDraftContent } from "~/lib/discardComposerDraft";

import { countPreparingComposerImages } from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";

export function warnAboutHiddenCharacters(prompt: LinkedPrompt): void {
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
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  const existing = draft?.prompt ?? "";
  if (
    (existing.trim().length === 0 || existing === prompt.text) &&
    !composerDraftHasUserContent(draft && { ...draft, prompt: "" }) &&
    countPreparingComposerImages(composerTargetKey(target)) === 0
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
