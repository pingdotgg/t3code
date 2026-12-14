export * from "@t3tools/shared/textDirection";

// Keep a leading Arabic-Indic year on the right until letters establish a direction.
export function leadingDigitDirection(text: string): "rtl" | undefined {
  return /^\s*[\u0660-\u0669\u06F0-\u06F9]/u.test(text) ? "rtl" : undefined;
}
