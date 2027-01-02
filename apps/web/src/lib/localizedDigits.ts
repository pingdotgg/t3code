import { insertLocalizedDigits as insertDigits } from "@t3tools/client-runtime/localized-digits";
import type { InputEvent } from "react";

/** `onBeforeInput` for a `type="number"` field, so it takes Persian and Arabic-Indic digits. */
export function insertLocalizedDigits(event: InputEvent<HTMLInputElement>) {
  insertDigits(event.currentTarget, event);
}
