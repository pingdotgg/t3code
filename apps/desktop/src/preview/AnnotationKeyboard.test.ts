import { describe, expect, it } from "vite-plus/test";

import { resolveAnnotationSubmission } from "./AnnotationKeyboard.ts";

const keyboardEvent = (
  overrides: Partial<Parameters<typeof resolveAnnotationSubmission>[0]> = {},
) => ({
  isTrusted: true,
  key: "Enter",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  repeat: false,
  isComposing: false,
  ...overrides,
});

describe("resolveAnnotationSubmission", () => {
  it("requires trusted input to attach or send an annotation", () => {
    expect(resolveAnnotationSubmission(keyboardEvent(), true)).toBe("attach");
    expect(resolveAnnotationSubmission(keyboardEvent({ metaKey: true }), true)).toBe("send");
    expect(resolveAnnotationSubmission(keyboardEvent({ isTrusted: false }), true)).toBeNull();
    expect(
      resolveAnnotationSubmission(keyboardEvent({ isTrusted: false, metaKey: true }), true),
    ).toBeNull();
  });

  it("ignores Alt+Enter and repeated Enter submissions", () => {
    expect(resolveAnnotationSubmission(keyboardEvent({ altKey: true }), true)).toBeNull();
    expect(
      resolveAnnotationSubmission(keyboardEvent({ metaKey: true, altKey: true }), true),
    ).toBeNull();
    expect(resolveAnnotationSubmission(keyboardEvent({ repeat: true }), true)).toBeNull();
    expect(
      resolveAnnotationSubmission(keyboardEvent({ ctrlKey: true, repeat: true }), true),
    ).toBeNull();
    expect(resolveAnnotationSubmission(keyboardEvent({ keyCode: 229 }), true)).toBeNull();
  });
});
