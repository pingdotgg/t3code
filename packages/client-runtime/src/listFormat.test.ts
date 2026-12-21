import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { formatConjunctionList } from "./listFormat.ts";

describe("formatConjunctionList", () => {
  it("falls back when Intl.ListFormat is unavailable", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, "ListFormat");
    Object.defineProperty(Intl, "ListFormat", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(formatConjunctionList([], "en")).toBe("");
      expect(formatConjunctionList(["A"], "en")).toBe("A");
      expect(formatConjunctionList(["A", "B"], "en")).toBe("A and B");
      expect(formatConjunctionList(["A", "B", "C"], "en")).toBe("A, B, and C");
      expect(formatConjunctionList(["A", "B", "C", "D"], "en")).toBe("A, B, C, and D");

      expect(formatConjunctionList(["A", "B"], "zh-CN", mSource, "narrow")).toBe("A、B");
      expect(formatConjunctionList(["A", "B", "C"], "zh", mSource, "narrow")).toBe("A、B、C");

      const resolveDe: M = (message, options) => {
        const english = mSource(message, options);
        return String(english).replace(" and ", " und ") as typeof english;
      };
      expect(formatConjunctionList(["A", "B"], "de-DE", resolveDe)).toBe("A und B");
      expect(formatConjunctionList(["A", "B"], "zh-CN", resolveDe, "long")).toBe("A und B");
    } finally {
      if (descriptor) {
        Object.defineProperty(Intl, "ListFormat", descriptor);
      } else {
        Reflect.deleteProperty(Intl, "ListFormat");
      }
    }
  });

  it("handles blank and invalid locale tags when Intl.ListFormat is available", () => {
    expect(formatConjunctionList(["A", "B"], "  ")).toBe("A and B");
    expect(formatConjunctionList(["A", "B", "C"], "zh-CN", mSource, "narrow")).toBe("A、B、C");
    expect(formatConjunctionList(["A", "B", "C"], "invalid_locale_tag!")).toBe("A, B, and C");
  });
});
