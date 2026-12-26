import { describe, expect, it } from "vite-plus/test";

import {
  HIDDEN_BROWSER_WEBVIEW_OFFSET,
  resolveHostedBrowserWebviewWrapperStyle,
} from "./hostedBrowserWebviewStyle";

describe("resolveHostedBrowserWebviewWrapperStyle", () => {
  it("keeps upstream's window origin without a backdrop", () => {
    expect(
      resolveHostedBrowserWebviewWrapperStyle({
        active: false,
        renderingActive: true,
        rect: null,
        hiddenSize: { width: 1280, height: 800 },
        hiddenBackdrop: null,
      }),
    ).toMatchObject({ left: 0, top: 0, width: 1280, height: 800, zIndex: -1 });
  });

  describe("behind the opaque inset of a translucent sidebar", () => {
    it("keeps a parked guest behind the sidebar inset, clipping each dimension independently", () => {
      for (const [sidebar, width, height, expectedWidth, expectedHeight] of [
        [300, 1280, 800, 600, 600],
        [300, 393, 500, 393, 500],
        [300, 393, 852, 393, 600],
        [300, 1280, 500, 600, 500],
        [0, 1280, 800, 900, 600],
      ] as const) {
        expect(
          resolveHostedBrowserWebviewWrapperStyle({
            active: false,
            renderingActive: true,
            rect: null,
            hiddenSize: { width, height },
            hiddenBackdrop: { x: sidebar, y: 0, width: 900 - sidebar, height: 600 },
          }),
        ).toMatchObject({
          left: sidebar,
          top: 0,
          width: expectedWidth,
          height: expectedHeight,
          zIndex: -1,
          pointerEvents: "none",
          visibility: "visible",
        });
      }
    });

    it("leaves shown and suspended webviews where upstream puts them", () => {
      const inset = { x: 260, y: 0, width: 1180, height: 900 };
      const rect = { x: 700, y: 40, width: 700, height: 820 };
      expect(
        resolveHostedBrowserWebviewWrapperStyle({
          active: true,
          renderingActive: true,
          rect,
          hiddenSize: { width: 1280, height: 800 },
          hiddenBackdrop: inset,
        }),
      ).toMatchObject({ left: 700, top: 40, width: 700, height: 820, zIndex: 30 });
      expect(
        resolveHostedBrowserWebviewWrapperStyle({
          active: false,
          renderingActive: false,
          rect,
          hiddenSize: { width: 1280, height: 800 },
          hiddenBackdrop: inset,
        }),
      ).toMatchObject({
        left: HIDDEN_BROWSER_WEBVIEW_OFFSET,
        top: HIDDEN_BROWSER_WEBVIEW_OFFSET,
      });
    });
  });
});
