import type { KeyboardEvent } from "react";

import { isTrailingDoubleClick } from "../Sidebar.logic";

/** For the button that takes focus after a send: the chat's shortcuts leave its Enter alone too. */
export const dropSecondEnter = {
  "data-drops-second-enter": "",
  onKeyDown: (event: KeyboardEvent) => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  },
};

/** Sending closes the box, so the second click of a double-click would land on what was behind it. */
export function dropSecondClick(page: Document) {
  const drop = (event: MouseEvent) => {
    if (!isTrailingDoubleClick(event.detail)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  page.addEventListener("mousedown", drop, { capture: true, once: true });
  page.addEventListener("click", drop, { capture: true, once: true });
}
