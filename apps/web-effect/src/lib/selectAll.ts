import { isMacPlatform, resolveEventKeys } from "@t3tools/shared/keybindings";

import { isEditableTarget } from "./editableFocus.ts";
import { currentPlatform } from "./keybindings.ts";

/** apps/web's isScopedSelectAllEvent: Cmd/Ctrl+A pressed inside the surface. */
export const isScopedSelectAll = (event: KeyboardEvent, surface: HTMLElement) =>
  !event.defaultPrevented &&
  !event.isComposing &&
  (isMacPlatform(currentPlatform())
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey) &&
  !event.shiftKey &&
  !event.altKey &&
  resolveEventKeys(event).has("a") &&
  event.target instanceof Node &&
  surface.contains(event.target);

/**
 * apps/web's sidebar: Cmd/Ctrl+A with focus on a row inside `node` would select the whole
 * window, so it selects nothing. A field inside keeps its own Select All.
 */
export function holdSelectAllWithin(node: HTMLElement): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (isScopedSelectAll(event, node) && !isEditableTarget(event.target)) event.preventDefault();
  };
  node.addEventListener("keydown", onKeyDown);
  return () => node.removeEventListener("keydown", onKeyDown);
}
