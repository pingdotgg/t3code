/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

interface RpcFrame {
  readonly _tag?: string;
  readonly id?: string;
  readonly tag?: string;
  readonly requestId?: string;
  readonly payload?: { readonly resource?: { readonly fileName?: string } };
  readonly exit?: { readonly value?: { readonly relativeUrl?: string } };
}

declare global {
  interface Window {
    renewAssetLinks: () => Promise<string>;
  }
}

function silentWav() {
  const sampleRate = 8_000;
  const wav = Buffer.alloc(44 + sampleRate * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

test(
  "A paused audio chip switches to its renewed link before the old one expires",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "tone.wav": silentWav() });
    const thread = await t3.thread({ project, title: "Voice memo", messages: ["first"] });

    await browser.addInitScript(() => {
      const renewals = new Map<Parameters<typeof window.clearTimeout>[0], () => void>();
      const schedule = window.setTimeout;
      const cancel = window.clearTimeout;
      window.setTimeout = ((run: TimerHandler, delay?: number, ...args: Array<unknown>) => {
        const handle = schedule(run, delay, ...args);
        if (delay === 30 * 60_000 && typeof run === "function") {
          renewals.set(handle, () => run(...args));
        }
        return handle;
      }) as typeof window.setTimeout;
      window.clearTimeout = (handle) => {
        renewals.delete(handle);
        cancel(handle);
      };
      const clipRequests = new Set<string>();
      let onMinted = (_url: string) => {};
      const frames = (data: unknown): Array<RpcFrame> => {
        if (typeof data !== "string") return [];
        const parsed: RpcFrame | Array<RpcFrame> = JSON.parse(data);
        return Array.isArray(parsed) ? parsed : [parsed];
      };
      window.WebSocket = class extends WebSocket {
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            for (const frame of frames(event.data)) {
              const url = frame.exit?.value?.relativeUrl;
              if (frame._tag === "Exit" && clipRequests.has(String(frame.requestId)) && url) {
                onMinted(new URL(url, location.href).href);
              }
            }
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          for (const frame of frames(data)) {
            if (
              frame.tag === "assets.createUrl" &&
              frame.payload?.resource?.fileName === "tone.wav"
            ) {
              clipRequests.add(String(frame.id));
            }
          }
          super.send(data);
        }
      };
      window.renewAssetLinks = () => {
        const minted = new Promise<string>((resolve) => {
          onMinted = resolve;
        });
        const due = new Map(renewals);
        renewals.clear();
        for (const [handle, run] of due) {
          cancel(handle);
          run();
        }
        return minted;
      };
    });

    await t3.open(thread);
    await screen.getByText("first fixture turn complete").waitFor();
    await browser
      .locator('form[data-chat-composer-form] input[type="file"]')
      .setInputFiles(`${project}/tone.wav`);
    await screen.getByRole("button", "File attachment, tone.wav", { exact: false }).waitFor();
    await screen.getByRole("button", "Submit message", { exact: true }).tap();

    await browser
      .locator('[data-message-role="user"] button[aria-label="Play tone.wav"]')
      .waitFor({ timeout: 30_000 });
    const audio = browser.locator('[data-message-role="user"] audio[aria-label="tone.wav"]');
    const first = await audio.getAttribute("src");

    const renewed = await browser.evaluate(() => window.renewAssetLinks());
    if (renewed === first) throw new Error("The renewal minted the same link.");
    await app.screenshot("paused-chip-after-link-renewal");

    await expect(audio).toHaveAttribute("src", renewed, { timeout: 5_000 });
  },
);
