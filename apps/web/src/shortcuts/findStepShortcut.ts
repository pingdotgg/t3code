import { useEffectEvent } from "react";
import { findStepFromShortcut } from "../keybindings";
import { isTerminalFocused } from "../lib/terminalFocus";
import { registerCommands } from "./dispatcher";

const SEARCH_FIELD_SELECTOR = '[role="search"], [role="searchbox"], input[type="search"]';

/**
 * Steps an open find bar on Mod+G and Mod+Shift+G from anywhere but the terminal or another
 * search field. Capture phase, so the chord wins over the chat's Mod+Shift+G branch picker.
 */
export function useFindStepShortcutRef(enabled: boolean, onStep: (delta: 1 | -1) => void) {
  const step = useEffectEvent((element: HTMLElement, event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return false;
    const delta = findStepFromShortcut(event);
    if (delta === null) return false;
    const search =
      event.target instanceof Element ? event.target.closest(SEARCH_FIELD_SELECTOR) : null;
    const owned = search === null ? !isTerminalFocused() : element.contains(search);
    if (!owned) return false;
    event.preventDefault();
    event.stopPropagation();
    onStep(delta);
  });
  return (element: HTMLElement | null) => {
    if (!element || !enabled) return;
    return registerCommands({}, { capture: true, onKeyDown: (event) => step(element, event) });
  };
}
