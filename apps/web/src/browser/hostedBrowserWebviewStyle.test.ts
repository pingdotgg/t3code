import { describe, expect, it } from "vite-plus/test";

import { resolveHostedBrowserWebviewWrapperStyle } from "./hostedBrowserWebviewStyle";

const hiddenSize = { width: 1280, height: 800 };

describe("resolveHostedBrowserWebviewWrapperStyle", () => {
  it.each([{ renderingActive: true }, { renderingActive: false, serverDriven: true }])(
    "keeps a capture-active or server-driven guest drawn but unseen behind translucent themes (%j)",
    (capture) => {
      const style = resolveHostedBrowserWebviewWrapperStyle({
        active: false,
        ...capture,
        rect: null,
        hiddenSize,
      });
      expect(style).toMatchObject({ left: 0, top: 0, zIndex: -1, visibility: "visible" });
      expect(style.opacity).toBeGreaterThan(0);
      expect(style.opacity).toBeLessThan(0.05);
    },
  );
});
