/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    microphoneScan: {
      holdNext: () => void;
      held: Promise<void>;
      release: () => void;
    };
  }
}

test(
  "A scan from closed Voice settings cannot add a disconnected microphone",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await browser.addInitScript(() => {
      const current = { kind: "audioinput", deviceId: "desk", label: "Desk microphone" };
      const temporary = { kind: "audioinput", deviceId: "usb", label: "USB microphone" };
      const held = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Array<typeof current>>();
      let holdNext = false;
      const media = navigator.mediaDevices;
      Object.defineProperty(media, "enumerateDevices", {
        configurable: true,
        value: () => {
          if (!holdNext) return Promise.resolve([current]);
          holdNext = false;
          held.resolve();
          return pending.promise;
        },
      });
      window.microphoneScan = {
        holdNext: () => {
          holdNext = true;
          media.dispatchEvent(new Event("devicechange"));
        },
        held: held.promise,
        release: () => pending.resolve([current, temporary]),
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
    await screen.getByRole("button", "Appearance", { exact: true }).tap();
    await screen.getByRole("textbox", "Interface font family").waitFor();
    await screen.getByRole("button", "Voice", { exact: true }).tap();
    await microphones.getByText("Desk microphone", { exact: true }).waitFor();

    await browser.evaluate(async () => {
      window.microphoneScan.release();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return null;
    });

    await app.screenshot("microphone-list-after-old-scan");
    await expect(microphones.getByText("USB microphone", { exact: true })).toHaveCount(0);
  },
);
