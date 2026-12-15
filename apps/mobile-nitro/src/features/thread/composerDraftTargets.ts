import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import type { RefObject } from "react";

import { setComposerDraftText } from "../../state/composerDrafts.ts";
import type { ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";

export type ComposerSelection = { readonly start: number; readonly end: number };

// Dictation can outlive the composer that started it and finish in a reopened thread.
export const draftLoaders = new Map<
  string,
  {
    readonly replace: (text: string, start?: number, end?: number) => void;
    readonly selection: RefObject<ComposerSelection | null>;
    readonly editor: RefObject<ComposerEditorHandle | null>;
  }
>();
export const citationInserters = new Map<string, (citation: AssistantCitation) => void>();

export const draftKeyOf = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** Puts `text` in the thread's composer, if it is on screen. */
export function loadComposerDraft(ref: ScopedThreadRef, text: string): void {
  const key = draftKeyOf(ref);
  globalVoiceSession.cancel(key);
  draftLoaders.get(key)?.replace(text);
}

/** Puts `text` in the thread's composer now if it is on screen, else its saved draft. */
export function queueComposerDraft(
  ref: ScopedThreadRef,
  text: string,
  mode: "replace" | "append" = "replace",
): void {
  const key = draftKeyOf(ref);
  if (mode === "replace") globalVoiceSession.cancel(key);
  const loader = draftLoaders.get(key);
  if (loader) loader.replace(text);
  else setComposerDraftText(key, text);
}
