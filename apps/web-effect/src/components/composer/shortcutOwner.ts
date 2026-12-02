import { FLOATING_LAYER } from "./promptEditor/typeToFocus.ts";

// apps/web's useChatShortcuts: a key press belongs to the side chat pane it was pressed in, or,
// in a popup portalled out of every pane, to the pane that last took focus or a pointer press.
// Every other press belongs to the main chat. Each composer listens on the document, so it acts
// only on presses its own pane owns.
export const SIDE_CHAT_PANE = "[data-side-chat-pane]";

/** The part of an element the owner rules read. */
export interface OwnerElement {
  readonly closest: (selector: string) => OwnerElement | null;
  readonly isConnected: boolean;
}

/** The side chat pane a press on `target` belongs to; null for the main chat. */
export const sideChatOwnerOf = (
  target: OwnerElement | null,
  popupOwner: OwnerElement | null,
): OwnerElement | null => {
  if (target === null) return null;
  const pane = target.closest(SIDE_CHAT_PANE);
  if (pane !== null) return pane;
  return target.closest(FLOATING_LAYER) !== null &&
    popupOwner?.isConnected === true &&
    popupOwner.closest("[inert]") === null
    ? popupOwner
    : null;
};

/** Whether the composer whose prompt is `prompt` owns a press on `target`. */
export const composerOwnsPress = (
  prompt: OwnerElement | null,
  target: OwnerElement | null,
  popupOwner: OwnerElement | null,
): boolean => sideChatOwnerOf(target, popupOwner) === (prompt?.closest(SIDE_CHAT_PANE) ?? null);

let popupOwner: Element | null = null;

const trackPopupOwner = (event: Event) => {
  const target = event.target;
  if (
    !(target instanceof Element) ||
    target.closest(FLOATING_LAYER) !== null ||
    target.hasAttribute("data-base-ui-focus-guard")
  )
    return;
  popupOwner = target.closest(SIDE_CHAT_PANE);
};

if (typeof document !== "undefined") {
  document.addEventListener("focusin", trackPopupOwner, true);
  document.addEventListener("pointerdown", trackPopupOwner, true);
}

/** Whether the composer whose prompt carries `data-composer-key={key}` owns the key being pressed. */
export const ownsKeyPress = (key: string): boolean =>
  typeof document === "undefined" ||
  composerOwnsPress(
    document.querySelector(`[data-composer-key="${CSS.escape(key)}"]`),
    document.activeElement,
    popupOwner,
  );
