import { markdownProseDirection, type TextDirection } from "@t3tools/shared/textDirection";

export * from "@t3tools/shared/textDirection";

// Keep a leading Arabic-Indic year on the right until the surrounding prose sets a direction.
export function leadingDigitDirection(text: string): TextDirection | undefined {
  if (!/^\s*[\u0660-\u0669\u06F0-\u06F9]/u.test(text)) return undefined;
  return markdownProseDirection(text) ?? "rtl";
}
