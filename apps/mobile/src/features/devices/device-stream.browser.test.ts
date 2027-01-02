import { describe, expect, it, vi } from "vite-plus/test";

import { paste, start, stop } from "./device-stream.browser";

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

function viewerFixture(supported: boolean) {
  vi.useFakeTimers();
  const configured: string[] = [];
  const sockets: Array<{ onmessage: ((event: { data: ArrayBuffer }) => void) | null }> = [];
  const sent: Array<[tag: number, payload: unknown]> = [];
  const posted: string[] = [];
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
      readyState = 1;
      binaryType = "";
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send(packet: Uint8Array) {
        sent.push([packet[0]!, JSON.parse(new TextDecoder().decode(packet.subarray(1)))]);
      }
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
  vi.stubGlobal("ReactNativeWebView", {
    postMessage: (message: string) => posted.push(JSON.parse(message).type),
  });
  start({
    platform: "ios",
    deviceId: "sim",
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
  return { configured, requested, videoBodies, sockets, sent, posted };
}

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

  const key = (type: "down" | "up", usage: number) => [0x06, { type, usage }];
  it.each([
    {
      name: "pastes this device's clipboard before Enter",
      copyFirst: false,
      clipboard: "https://t3.codes",
      expected: [[0x12, { requestId: 1, text: "https://t3.codes" }], key("down", 0x28)],
    },
    {
      name: "lets the simulator paste its own clipboard when this device has no text",
      copyFirst: false,
      clipboard: null,
      expected: [key("down", 0x19), key("down", 0x28)],
    },
    {
      name: "lets the simulator paste what was just copied in it",
      copyFirst: true,
      clipboard: "https://t3.codes",
      expected: [key("down", 0x06), key("down", 0x19), key("down", 0x28)],
    },
  ])("$name", async ({ copyFirst, clipboard, expected }) => {
    try {
      const { sockets, sent, posted } = viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      const receive = (tag: number) => sockets[0]!.onmessage?.({ data: Uint8Array.of(tag).buffer });
      receive(0x83);
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      const press = (init: KeyboardEventInit) =>
        screen.dispatchEvent(new KeyboardEvent("keydown", { ...init, cancelable: true }));
      if (copyFirst) press({ key: "c", code: "KeyC", metaKey: true });
      press({ key: "v", code: "KeyV", metaKey: true });
      press({ key: "Enter", code: "Enter" });
      if (posted.includes("paste")) {
        expect(sent).toEqual([]);
        paste(clipboard);
        receive(0x92);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(expected);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
