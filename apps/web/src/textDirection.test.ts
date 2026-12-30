import { describe, expect, it } from "vite-plus/test";

import {
  markdownFieldsDirection,
  markdownProseDirection,
  reorderedNumbers,
  textDirection,
  withTextDirectionMark,
} from "./textDirection";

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

describe("reorderedNumbers", () => {
  it.each([
    [
      "phone numbers",
      "اتصل +1 (555) 123-4567 أو 050 123 4567",
      ["+1 (555) 123-4567", "050 123 4567"],
    ],
    ["a timestamp", "في 2026-12-30T10:30:00Z", ["2026-12-30T10:30:00Z"]],
    ["no range, list of numbers or hyphenated name", "من 10-20 ثم 100 200 300 كوفيد-19", []],
    ["nothing after a Latin word, which already reads as typed", "إصدار GPT 2026-12-30", []],
  ])("finds %s", (_, text, found) => {
    const { numbers } = reorderedNumbers(text, true);
    expect(numbers.map(({ start, end }) => text.slice(start, end))).toEqual(found);
  });
});

describe("withTextDirectionMark", () => {
  it.each([
    ["mostly Arabic after an English term", "API مفتاح الوصول إلى الخدمة.", "\u200f"],
    ["mostly English after an Arabic word", "مرحبا is the login screen label", "\u200e"],
    ["Arabic", "مفتاح الوصول إلى الخدمة.", ""],
    ["English", "Something is broken", ""],
    ["no letters", "123", ""],
  ])("marks %s only when its first letter misleads", (_, text, mark) => {
    expect(withTextDirectionMark(text)).toBe(mark + text);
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
    ["tildes inside Arabic prose", "API ~~~ هذا نص عربي واضح", "rtl"],
    ["an escaped tilde run opening a line", "API\n\\~~~ هذا نص عربي واضح", "rtl"],
    [
      "Arabic around a tilde fence whose code holds a tilde run",
      "تحقق:\n~~~js\nconst total = items.map((item) => item.price); // ~~~ later\nconsole.log(total);\n~~~\nهل يعمل؟",
      "rtl",
    ],
    [
      "Arabic before a tilde fence on lines that end in a lone carriage return",
      "هل يعمل هذا المثال؟\r~~~js\rconst total = items.map(x => x.price).filter(Boolean);\r~~~",
      "rtl",
    ],
    [
      "Arabic around a tilde fence on lines that end in a lone carriage return",
      "API\r~~~js\rconst total = items.map(x => x.price).filter(Boolean);\r~~~\rهل يعمل هذا المثال؟",
      "rtl",
    ],
    ["Arabic inside a tilde fence", "API\n~~~\nهذا نص عربي واضح\n~~~", "ltr"],
    ["Arabic inside an unclosed tilde fence", "API\n~~~\nهذا نص عربي واضح", "ltr"],
    [
      "Arabic inside a tilde fence after a tilde run with text behind it",
      "API\n~~~\n~~~ x\nهذا نص عربي واضح\nهذا نص عربي واضح\n~~~",
      "ltr",
    ],
    ["Arabic inside a quoted tilde fence", "API\n> ~~~\n> هذا نص عربي واضح\n> ~~~", "ltr"],
    ["Arabic inside a list tilde fence", "API\n1. - ~~~\n     هذا نص عربي واضح\n     ~~~", "ltr"],
  ])("reads %s", (_, markdown, direction) => {
    expect(markdownProseDirection(markdown)).toBe(direction);
  });

  it("reads flattened prose as one line, still without its fenced code", () => {
    const markdown =
      "هل يعمل\n~~~\nهذا نص عربي واضح جدا\n~~~\nهل يعمل الآن\nRun the full build again now";
    expect(markdownProseDirection(markdown)).toBe("rtl");
    expect(markdownProseDirection(markdown, { flatten: true })).toBe("ltr");
  });
});

describe("markdownFieldsDirection", () => {
  it("weighs short option labels with the prose around them, not as sentences of their own", () => {
    expect(
      markdownFieldsDirection([
        "قاعدة البيانات",
        "أي محرك تريد استخدامه لتخزين البيانات في هذا المشروع؟",
        "PostgreSQL",
        "MySQL",
        "SQLite",
      ]),
    ).toBe("rtl");
  });

  it("keeps a fence left open in one field from hiding the next", () => {
    expect(
      markdownFieldsDirection(["Review", "~~~js\nconst a = one;", "هل توافق على التغيير؟"]),
    ).toBe("rtl");
  });

  it("finds a tilde fence that opens a later field", () => {
    expect(markdownFieldsDirection(["API", "~~~\nهذا نص عربي واضح\n~~~"])).toBe("ltr");
  });
});
