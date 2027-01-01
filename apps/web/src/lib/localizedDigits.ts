import { toAsciiDigits } from "@t3tools/client-runtime/ascii-digits";
import type { InputEvent } from "react";

/**
 * The zero of the digits this browser's number inputs use, read from its own "at least 1" message.
 * Intl can name other digits: for ar-EG it gives Arabic-Indic ones, which Chrome's input drops.
 */
function numberInputZero(document: Document): number {
  const probe = document.createElement("input");
  probe.type = "number";
  probe.min = "1";
  probe.value = "0";
  const one = /\p{Nd}/u.exec(probe.validationMessage)?.[0] ?? "1";
  return one.codePointAt(0)! - 1;
}

/**
 * `onBeforeInput` for a `type="number"` field. It drops Persian and Arabic-Indic digits other than
 * its own, and mixed digits make it invalid, so they are inserted as the digits the field uses.
 */
export function insertLocalizedDigits(event: InputEvent<HTMLInputElement>) {
  const ascii = toAsciiDigits(event.data);
  if (ascii === event.data) return;
  const { ownerDocument } = event.currentTarget;
  const zero = numberInputZero(ownerDocument);
  const text = ascii.replace(/\d/g, (digit) => String.fromCodePoint(zero + Number(digit)));
  if (text === event.data) return;
  event.preventDefault();
  // A number input has no selection API, and this inserts at the caret.
  ownerDocument.execCommand("insertText", false, text);
}
