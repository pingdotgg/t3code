import type { SyntheticEvent } from "react";

import { isEditableFocused } from "~/lib/editableFocus";

import { isTrailingDoubleClick } from "../Sidebar.logic";

const SECOND_ENTER_MS = 500;
const sentAt = new WeakMap<Document, number>();

/** Whether this Enter still belongs to the send before it: held down, or pressed twice. */
export function isSecondEnterOfSend(event: KeyboardEvent, page: Document): boolean {
  // An open box guards its own sends, and Enter in it is new text.
  if (event.key !== "Enter" || isEditableFocused(event.target)) return false;
  const at = sentAt.get(page);
  if (at === undefined) return false;
  if (event.repeat || event.timeStamp - at < SECOND_ENTER_MS) return true;
  sentAt.delete(page);
  return false;
}

/**
 * Sending closes the box and moves the focus, so the second half of a double-click or a second
 * Enter would act on what is there instead. The chat's shortcuts run before the listener here and
 * ask `isSecondEnterOfSend` themselves.
 */
export function dropSecondSend(sent: SyntheticEvent<Element>) {
  const page = sent.currentTarget.ownerDocument;
  sentAt.set(page, sent.timeStamp);
  const drop = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const dropClick = (event: MouseEvent) => {
    if (isTrailingDoubleClick(event.detail)) drop(event);
  };
  const dropEnter = (event: KeyboardEvent) => {
    if (isSecondEnterOfSend(event, page)) drop(event);
    else if (event.key === "Enter") page.removeEventListener("keydown", dropEnter, true);
  };
  page.addEventListener("mousedown", dropClick, { capture: true, once: true });
  page.addEventListener("click", dropClick, { capture: true, once: true });
  page.addEventListener("keydown", dropEnter, true);
}
