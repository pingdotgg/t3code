import type { KeyboardEvent } from "react";

import { isTrailingDoubleClick } from "../Sidebar.logic";

export const dropSecondEnter = {
  "data-drops-second-enter": "",
  onKeyDown: (event: KeyboardEvent) => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  },
};

export function dropSecondClick(page: Document) {
  const drop = (event: MouseEvent) => {
    if (!isTrailingDoubleClick(event.detail)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  page.addEventListener("mousedown", drop, { capture: true, once: true });
  page.addEventListener("click", drop, { capture: true, once: true });
}
