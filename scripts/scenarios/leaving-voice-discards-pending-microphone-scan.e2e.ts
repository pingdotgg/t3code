/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    microphoneScan: {
      holdNext: () => void;
      held: Promise<void>;
      release: () => Promise<void>;
    };
  }
}

test(
  "A scan from closed Voice settings cannot add a disconnected microphone",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await browser.addInitScript(() => {
      const desk = { kind: "audioinput", deviceId: "desk", label: "Desk microphone" };
      const usb = { kind: "audioinput", deviceId: "usb", label: "USB microphone" };
      const { promise: held, resolve: markHeld } = Promise.withResolvers<void>();
      const { promise: late, resolve: releaseLate } = Promise.withResolvers<Array<typeof desk>>();
      let holdNext = false;
      const media = navigator.mediaDevices;
      Object.defineProperty(media, "enumerateDevices", {
        configurable: true,
        value: () => {
          if (!holdNext) return Promise.resolve([desk]);
          holdNext = false;
          markHeld();
          return late;
        },
      });
      window.microphoneScan = {
        holdNext: () => {
          holdNext = true;
          media.dispatchEvent(new Event("devicechange"));
        },
        held,
        release: async () => {
          // The scan saw a microphone that is gone by the time it finishes.
          releaseLate([desk, usb]);
          // Let the enumeration's promise continuations finish in this task.
          await new Promise<void>((resolve) => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => {
              port1.close();
              port2.close();
              resolve();
            };
            port2.postMessage(null);
          });
        },
      };
    });

    await t3.open("/settings/voice");
    const microphones = screen.getByRole("list", "Microphones, preferred first");
    await microphones.getByText("Desk microphone", { exact: true }).waitFor();
    await browser.evaluate(async () => {
      window.microphoneScan.holdNext();
      await window.microphoneScan.held;
      return null;
    });
    // Leave through the sidebar so the page, and the held scan, stay alive.
    await screen.getByRole("button", "Appearance", { exact: true }).tap();
    await screen.getByRole("textbox", "Interface font family").waitFor();
    await browser.evaluate(async () => {
      await window.microphoneScan.release();
      return null;
    });
    await screen.getByRole("button", "Voice", { exact: true }).tap();
    await expect(microphones.getByText("Desk microphone", { exact: true })).toBeVisible();
    await app.screenshot("microphone-list-after-old-scan");
    await expect(microphones.getByText("USB microphone", { exact: true })).toHaveCount(0);
  },
);
