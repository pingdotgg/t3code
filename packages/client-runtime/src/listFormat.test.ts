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
    } finally {
      if (descriptor) {
        Object.defineProperty(Intl, "ListFormat", descriptor);
      } else {
        Reflect.deleteProperty(Intl, "ListFormat");
      }
    }
  });

  it("falls back when Intl.ListFormat rejects an invalid locale tag", () => {
    expect(formatConjunctionList(["A", "B", "C"], "invalid_locale_tag!")).toBe("A, B, and C");
  });
});
