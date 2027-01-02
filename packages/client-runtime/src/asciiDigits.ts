/** `value` with Persian (۰-۹) and Arabic-Indic (٠-٩) digits as 0-9, which is all `\d` and `Number` read. */
export function toAsciiDigits(value: string): string {
  return value.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) =>
    String(digit.charCodeAt(0) & 0xf),
  );
}

/** A typed decimal as `Number` reads it: ASCII digits, and a point for a decimal comma or Arabic mark. */
export function toAsciiDecimal(value: string): string {
  return toAsciiDigits(value.trim()).replace(/[,\u066b]/, ".");
}
