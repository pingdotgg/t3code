/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    previewOpenHeld: Promise<void>;
    releasePreviewOpen: () => void;
  }
}

test(
  "A browser opened from a new tab lands in that tab when the terminal opens while it loads",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Placement check", messages: ["Start"] });
    await browser.setViewport({ width: 1440, height: 900 });
    await browser.addInitScript(() => {
      const held = Promise.withResolvers<void>();
      window.previewOpenHeld = held.promise;
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private previewOpenId: string | undefined;
        private released = false;
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            if (this.previewOpenId === undefined || this.released) return;
            const reply = [JSON.parse(String(event.data))]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === this.previewOpenId,
              );
            if (!reply) return;
            event.stopImmediatePropagation();
            this.released = true;
            window.releasePreviewOpen = () =>
              this.dispatchEvent(new MessageEvent("message", { data: event.data }));
            held.resolve();
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string" && this.previewOpenId === undefined) {
            const request = [JSON.parse(data)].flat().find((frame) => frame.tag === "preview.open");
            if (request) this.previewOpenId = String(request.id);
          }
          super.send(data);
        }
      };
    });

    await t3.open(thread);
    await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
    await screen.getByRole("button", "New tab", { exact: true }).tap();
    await screen.getByRole("button", /^Browser/).tap();
    await browser.evaluate(() => window.previewOpenHeld.then(() => null));
    await browser.keyboard.press("ControlOrMeta+j");
    await browser.evaluate(() => {
      window.releasePreviewOpen();
      return null;
    });

    await browser.locator("[data-preview-view]").waitFor({ state: "attached" });
    const chatStrip = await browser.evaluate(
      () =>
        Array.from(
          document.querySelectorAll("[data-layout-tab-strip]"),
          (strip) => strip.textContent,
        ).find((text) => text?.includes("Placement check")) ?? null,
    );
    await app.screenshot("browser-after-terminal-opened-during-load");
    expect(chatStrip).toContain("Browser");
  },
);
