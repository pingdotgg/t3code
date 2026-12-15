import { describe, expect, it } from "vite-plus/test";

import { shouldRedirectInputToComposer, shouldTypeToFocusComposer } from "./composerFocusRedirect";

describe("composerFocusRedirect", () => {
  it("does not redirect typing or input targeting a webview or iframe into the composer", () => {
    for (const tag of ["webview", "iframe"] as const) {
      const element = document.createElement(tag);
      document.body.append(element);
      try {
        let keydownAllowed: boolean | null = null;
        let inputAllowed: boolean | null = null;
        const onKeyDown = (event: KeyboardEvent) => {
          keydownAllowed = shouldTypeToFocusComposer(event);
          inputAllowed = shouldRedirectInputToComposer(event);
        };
        window.addEventListener("keydown", onKeyDown, true);
        try {
          element.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
        } finally {
          window.removeEventListener("keydown", onKeyDown, true);
        }
        expect(keydownAllowed).toBe(false);
        expect(inputAllowed).toBe(false);
      } finally {
        element.remove();
      }
    }
  });

  it("redirects plain character keys from non-editable workspace elements", () => {
    let keydownAllowed: boolean | null = null;
    const onKeyDown = (event: KeyboardEvent) => {
      keydownAllowed = shouldTypeToFocusComposer(event);
    };
    window.addEventListener("keydown", onKeyDown, true);
    try {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    } finally {
      window.removeEventListener("keydown", onKeyDown, true);
    }
    expect(keydownAllowed).toBe(true);
  });
});
