import * as Schema from "effect/Schema";
import { focusedClipboard } from "./ownerWindow.ts";

/**
 * apps/web's writeTextToClipboard: the async clipboard, or on plain http (a LAN or tailnet origin,
 * which has none) a copy command on a hidden textarea.
 */
/** The page has neither the async clipboard nor a working copy command. */
export class ClipboardUnavailableError extends Schema.TaggedError<ClipboardUnavailableError>()(
  "ClipboardUnavailableError",
  {},
) {}

export const writeClipboardText = (text: string): Promise<void> => {
  const clipboard = typeof navigator === "undefined" ? undefined : focusedClipboard();
  // apps/web: a refused async write (no permission, an unfocused page) falls back to the command.
  if (typeof clipboard?.writeText === "function") {
    return clipboard
      .writeText(text)
      .catch((cause: unknown) => (copyWithCommand(text) ? undefined : Promise.reject(cause)));
  }
  return copyWithCommand(text)
    ? Promise.resolve()
    : Promise.reject(new ClipboardUnavailableError());
};

const copyWithCommand = (text: string): boolean => {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  textarea.style.fontSize = "16px";
  const previouslyFocused = document.activeElement;
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus({ preventScroll: true });
  }
};
