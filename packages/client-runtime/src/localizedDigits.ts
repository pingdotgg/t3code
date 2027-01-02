import { toAsciiDigits } from "./asciiDigits.ts";

/**
 * The zero and decimal mark this browser's number inputs use, read from its own "at least 1.5" message.
 * Intl can name other digits: for ar-EG it gives Arabic-Indic ones, which Chrome's input drops.
 */
function numberInputFormat(document: Document): { zero: number; decimal: string } {
  const probe = document.createElement("input");
  probe.type = "number";
  probe.min = "1.5";
  probe.value = "0";
  const [, one = "1", decimal = "."] =
    /(\p{Nd})(\P{Nd})\p{Nd}/u.exec(probe.validationMessage) ?? [];
  return { zero: one.codePointAt(0)! - 1, decimal };
}

/**
 * Handles `beforeinput` on a `type="number"` field. It drops Persian and Arabic-Indic digits other
 * than its own, and mixed digits make it invalid, so they are inserted as the digits the field uses.
 * The same goes for the Arabic decimal mark: without it, "۲٫۵" would read as 25.
 */
export function insertLocalizedDigits(
  input: HTMLInputElement,
  event: { readonly data: string | null; preventDefault(): void },
) {
  if (event.data === null) return;
  const ascii = toAsciiDigits(event.data);
  if (ascii === event.data && !ascii.includes("\u066b")) return;
  const { ownerDocument } = input;
  const { zero, decimal } = numberInputFormat(ownerDocument);
  const text = ascii
    .replace(/\d/g, (digit) => String.fromCodePoint(zero + Number(digit)))
    .replaceAll("\u066b", decimal);
  if (text === event.data) return;
  event.preventDefault();
  // A number input has no selection API, and this inserts at the caret.
  ownerDocument.execCommand("insertText", false, text);
}
