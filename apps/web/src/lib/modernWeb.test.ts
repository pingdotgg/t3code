import { describe, expect, it } from "vite-plus/test";

import { isImeComposingEnter } from "./modernWeb";

describe("isImeComposingEnter", () => {
  it("returns false for plain Enter and non-Enter keys", () => {
    expect(isImeComposingEnter({ key: "Enter" })).toBe(false);
    expect(isImeComposingEnter({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposingEnter({ key: "a", isComposing: true, keyCode: 229 })).toBe(false);
  });

  it("detects composition via isComposing, nativeEvent.isComposing, and Safari keyCode 229", () => {
    expect(isImeComposingEnter({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", nativeEvent: { keyCode: 229 } })).toBe(true);
  });
});
