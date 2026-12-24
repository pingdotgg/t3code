import type { KeyboardEvent } from "react";
import { flushSync } from "react-dom";

// Base UI commits on blur but not on Enter; refocus so keyboard users stay put.
// It has no cancel, so Escape commits an emptied field, which brings back the saved number.
export function commitNumberFieldOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  const input = event.currentTarget;
  if (event.key === "Enter") {
    input.blur();
    input.focus();
  } else if (event.key === "Escape") {
    const typed = input.value;
    // React ignores a value set by assignment.
    input.setRangeText("", 0, typed.length);
    flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    flushSync(() => input.blur());
    input.focus();
    if (input.value === typed) return;
    // An unhandled Escape closes the settings page.
    event.preventDefault();
    event.stopPropagation();
  }
}
