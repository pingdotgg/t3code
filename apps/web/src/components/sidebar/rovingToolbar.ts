import { rovingTargetIndex } from "./sidebarKeyboard.logic";

const ITEM = "button:not(:disabled), a[href]";

/**
 * Makes `root` one Tab stop whose controls are reached with Up, Down, Home and End, as a vertical
 * toolbar. The controls come from the DOM, so ones that mount later (Clear, pinned views, the
 * update pill) join without their owners knowing. Escape calls `onEscape`. Every key handled is
 * consumed, so app-wide key observers do not also act on it.
 */
export function installRovingToolbar(root: HTMLElement, onEscape: () => void): () => void {
  let current: HTMLElement | null = null;
  const items = () => Array.from(root.querySelectorAll<HTMLElement>(ITEM));

  const sync = () => {
    const list = items();
    if (current === null || !list.includes(current)) {
      current =
        list.find((item) => item.getAttribute("aria-pressed") === "true") ?? list[0] ?? null;
    }
    for (const item of list) item.tabIndex = item === current ? 0 : -1;
  };

  const onFocusIn = (event: FocusEvent) => {
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM) : null;
    if (item === null || !root.contains(item)) return;
    current = item;
    sync();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onEscape();
      return;
    }
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLElement);
    const target = rovingTargetIndex(event.key, index, list.length);
    if (target === null) return;
    event.preventDefault();
    list[target]?.focus();
  };

  const observer = new MutationObserver(sync);
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  root.addEventListener("focusin", onFocusIn);
  root.addEventListener("keydown", onKeyDown);
  sync();
  return () => {
    observer.disconnect();
    root.removeEventListener("focusin", onFocusIn);
    root.removeEventListener("keydown", onKeyDown);
  };
}
