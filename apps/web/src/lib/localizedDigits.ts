import { toAsciiDigits } from "@t3tools/client-runtime/ascii-digits";
import type { InputEvent } from "react";

/** `onBeforeInput` for a `type="number"` field, which drops Persian and Arabic-Indic digits. */
export function insertLocalizedDigitsAsAscii(event: InputEvent<HTMLInputElement>) {
  const ascii = toAsciiDigits(event.data);
  if (ascii === event.data) return;
  event.preventDefault();
  // A number input has no selection API, and this inserts at the caret.
  event.currentTarget.ownerDocument.execCommand("insertText", false, ascii);
}
