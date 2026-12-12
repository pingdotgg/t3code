import { describe, expect, it } from "vite-plus/test";

import { markdownProseDirection, textDirection } from "./textDirection";

describe("textDirection", () => {
  it.each([
    ["Arabic", "اكتب دالة تجمع الأرقام", "rtl"],
    ["English", "fix the failing test", "ltr"],
    [
      "Arabic that opens with an English term",
      "StrictMode: يعيد الـ render مرتين في التطوير",
      "rtl",
    ],
    ["English quoting one Arabic word", "translate the label مرحبا for the login screen", "ltr"],
    [
      "tied sentences use the whole-text word majority",
      "Done. تم إصلاح المشكلة في الملف الرئيسي",
      "rtl",
    ],
    [
      "mostly Arabic sentences beside one long English one",
      "هذا مثال على paragraph يحتوي على نص عربي و English words معًا. Arabic text should flow right-to-left while English words like JavaScript, React, and API should remain left-to-right within the same line. الأرقام 1234567890 ورموز مثل @username و #hashtag و 100$ تظهر في الاتجاه الصحيح. هذه جملة لاختبار RTL rendering في المتصفح أو المحرر.",
      "rtl",
    ],
    ["slash-joined Hebrew words", "English. שלום/עולם", "rtl"],
    ["Arabic around a path with an Arabic file name", "راجع src/components/ui/forms/زر.tsx", "rtl"],
    [
      "Arabic around a file mention",
      "راجع @apps/web/src/components/ChatView.tsx وأصلح الخطأ",
      "rtl",
    ],
  ])("reads %s", (_, text, direction) => {
    expect(textDirection(text)).toBe(direction);
  });
});

describe("markdownProseDirection", () => {
  it.each([
    [
      "Hebrew around a code block",
      "תתקן את זה:\n```ts\nexport function useCheckout(props: CheckoutProps) {\n  return props.items.length;\n}\n```\nותריץ שוב",
      "rtl",
    ],
    ["Hebrew around inline code", "לערוך את `apps/web/src/chat.tsx` או להשאיר `useMemo`?", "rtl"],
    ["Hebrew between escaped backticks", "Go \\`שלום עולם יפה\\`", "rtl"],
    ["Hebrew after an escaped backtick run", "Go \\```שלום עולם יפה", "rtl"],
    ["Hebrew after an escaped tilde run", "Go \\~~~שלום עולם יפה", "rtl"],
    [
      "Hebrew between unmatched backticks across paragraphs",
      "Start `שלום עולם\n\nשלום יפה`",
      "rtl",
    ],
    ["Hebrew across CR-only paragraphs", "Start `שלום עולם\r\rשלום יפה`", "rtl"],
    ["Hebrew across quoted paragraphs", "> Start `שלום עולם\n>\n> שלום יפה`", "rtl"],
    ["Hebrew around inline code with one CRLF", "שלום `one two\r\nthree four`", "rtl"],
    [
      "Hebrew after inline code that follows an escaped backtick",
      "Go \\```one two`` שלום עולם יפה",
      "rtl",
    ],
    [
      "Hebrew around soft-wrapped inline code after escaped backslash",
      "שלום \\\\`one two\nthree four`",
      "rtl",
    ],
  ])("reads %s", (_, markdown, direction) => {
    expect(markdownProseDirection(markdown)).toBe(direction);
  });
});
