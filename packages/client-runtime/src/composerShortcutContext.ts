import type { ClientSettings } from "@t3tools/contracts/settings";

/**
 * What the composer adds to a keybinding `when` context: `composerEmpty`, which a binding that
 * acts on the thread instead of the draft (Ctrl+Enter's Send now) checks, and
 * `composerRequiresModifier`.
 */
export interface ComposerShortcutState {
  /** A queued message is being edited in the composer. */
  readonly editingQueuedMessage: boolean;
  /** The agent has a question the composer answers. */
  readonly pendingQuestion: boolean;
  /** Attachments, context or a reply the draft holds besides its text. */
  readonly hasNonPromptContent: boolean;
  /** Images still being prepared for the draft. */
  readonly preparingImages: boolean;
  /** Attached context still on its way into the draft (pasted links, previewed files). */
  readonly pendingDraftWork: boolean;
  /** Dictation is starting, recording or transcribing into the composer. */
  readonly dictating: boolean;
  readonly prompt: string;
}

/** Nothing owns the composer and the draft holds nothing. */
export function composerShortcutEmpty(state: ComposerShortcutState): boolean {
  return (
    !state.editingQueuedMessage &&
    !state.pendingQuestion &&
    !state.hasNonPromptContent &&
    !state.preparingImages &&
    !state.pendingDraftWork &&
    !state.dictating &&
    state.prompt.trim().length === 0
  );
}

/** Mobile's Return key choice; `send-single-line` sends until the draft has a line break. */
export type ComposerEnterBehavior = "send" | "send-single-line" | "newline";

/** What Return does for this draft, as the native editors take it. */
export function composerReturnAction(
  behavior: ComposerEnterBehavior,
  prompt: string,
): "send" | "newline" {
  return behavior === "send-single-line"
    ? composerRequiresModifier("mod-enter-multiline", prompt)
      ? "newline"
      : "send"
    : behavior;
}

/** Enter alone does not send this prompt. */
export function composerRequiresModifier(
  sendShortcut: ClientSettings["sendShortcut"] | undefined,
  prompt: string,
): boolean {
  return (
    sendShortcut === "mod-enter" ||
    (sendShortcut === "mod-enter-multiline" && /[\r\n]/.test(prompt))
  );
}
