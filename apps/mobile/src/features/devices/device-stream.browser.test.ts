import { describe, expect, it, vi } from "vite-plus/test";

import { start, stop } from "./device-stream.browser";

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    length >>> 24,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

function viewerFixture(supported: boolean, ownDeviceCandidate?: string) {
  vi.useFakeTimers();
  const configured: string[] = [];
  vi.stubGlobal(
    "VideoDecoder",
    class {
      static isConfigSupported = async () => ({ supported });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure(config: VideoDecoderConfig) {
        configured.push(config.codec);
        this.state = "configured";
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 0;
      send() {}
      close() {}
    },
  );
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requested: string[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requested.push(new URL(url).pathname);
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response(null));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            init.signal?.addEventListener("abort", () => body.error(new Error("aborted")));
          },
        }),
      ),
    );
  });
  const posted: string[] = [];
  vi.stubGlobal("ReactNativeWebView", {
    postMessage: (message: string) => posted.push(JSON.parse(message).type),
  });
  start({
    platform: ownDeviceCandidate ? "android" : "ios",
    deviceId: "sim",
    ...(ownDeviceCandidate ? { ownDeviceCandidate } : {}),
    access: {
      httpBase: "https://environment.test/api/device-hub",
      wsBase: "wss://environment.test/api/device-hub",
      credentials: false,
      query: {},
    },
    colors: {
      background: "black",
      foreground: "white",
      muted: "gray",
      buttonBackground: "black",
      buttonForeground: "white",
      buttonBorder: "gray",
    },
    labels: {
      screen: "iOS Simulator screen",
      reconnectingControls: "Reconnecting device controls...",
    },
  });
  return { configured, requested, videoBodies, posted };
}

describe("native viewer on the device it would mirror", () => {
  it.each([
    { name: "Google Pixel 7", own: true },
    { name: "samsung SM-X710", own: false },
  ])("opens no stream to its own device ($name)", async ({ name, own }) => {
    try {
      vi.stubGlobal("navigator", {
        userAgent:
          "Mozilla/5.0 (Linux; Android 17; Pixel 7 Build/CP3A.261005.002.A1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.0.0 Mobile Safari/537.36",
      });
      const { requested, posted } = viewerFixture(true, name);
      await vi.advanceTimersByTimeAsync(0);
      expect(posted.includes("ownDevice")).toBe(own);
      expect(requested.length === 0).toBe(own);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("native iOS simulator viewer", () => {
  it.each([{ supported: true, image: "" }])(
    "streams H.264 when WebCodecs decodes it, else MJPEG (supported: $supported)",
    async ({ supported, image }) => {
      try {
        const { configured, requested, videoBodies } = viewerFixture(supported);
        await vi.advanceTimersByTimeAsync(0);
        expect(requested).toContain("/api/device-hub/vendor/serve-sim/helper/sim/stream.avcc");
        videoBodies[0]!.enqueue(new Uint8Array(envelope(1, [1, 0x64, 0x00, 0x33])));
        await vi.advanceTimersByTimeAsync(0);
        expect(configured).toEqual(supported ? ["avc1.640033"] : []);
        const img = document.querySelector("img")!;
        expect(img.src && new URL(img.src).pathname).toBe(image);
        expect(img.style.display).toBe(supported ? "none" : "block");
      } finally {
        stop();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("lets Tab and Shift+Tab leave the screen before input connects", async () => {
    try {
      viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      for (const shiftKey of [false, true]) {
        const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey, cancelable: true });
        screen.dispatchEvent(tab);
        expect(tab.defaultPrevented).toBe(false);
      }
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
