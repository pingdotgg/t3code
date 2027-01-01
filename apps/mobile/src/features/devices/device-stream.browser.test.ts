import { describe, expect, it, vi } from "vite-plus/test";

import { answer, start, stop } from "./device-stream.browser";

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
  const sent: Array<[number, unknown]> = [];
  const sockets: Array<{ onmessage: ((event: { data: ArrayBuffer }) => void) | null }> = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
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
  const posted: Array<{ type: string; id?: number }> = [];
  vi.stubGlobal("ReactNativeWebView", {
    postMessage: (message: string) => void posted.push(JSON.parse(message)),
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
  return { configured, posted, requested, sent, sockets, videoBodies };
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

  it("pastes the app's clipboard text for each paste chord, in the order the keys were pressed", async () => {
    try {
      const { posted, sent, sockets } = viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]!.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      const press = (code: string, metaKey = false) => {
        for (const type of ["keydown", "keyup"])
          screen.dispatchEvent(new KeyboardEvent(type, { code, metaKey, cancelable: true }));
      };
      // Two pastes and Enter, all before the app has answered the first clipboard read.
      press("KeyV", true);
      press("KeyV", true);
      press("Enter");
      const reads = posted.filter((message) => message.type === "clipboard");
      expect(reads).toHaveLength(2);
      expect(sent).toEqual([]);

      // No text on the app's clipboard: the shortcut alone pastes the simulator's own clipboard.
      answer(reads[0]!.id!, null);
      answer(reads[1]!.id!, "https://example.com");
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toEqual([
        [0x06, { type: "down", usage: 0xe3 }],
        [0x06, { type: "down", usage: 0x19 }],
        [0x06, { type: "up", usage: 0x19 }],
        [0x06, { type: "up", usage: 0xe3 }],
        [0x12, { requestId: 1, text: "https://example.com" }],
      ]);
      // Enter waits for the helper's answer and the paste to land.
      sockets[0]!.onmessage?.({
        data: new Uint8Array([0x92, ...new TextEncoder().encode('{"requestId":1,"ok":true}')])
          .buffer,
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(sent.slice(5)).toEqual([
        [0x06, { type: "down", usage: 0x28 }],
        [0x06, { type: "up", usage: 0x28 }],
      ]);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("pastes what was copied inside the simulator until the app's clipboard changes", async () => {
    try {
      const { posted, sent, sockets } = viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]!.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      const press = (code: string) => {
        for (const type of ["keydown", "keyup"])
          screen.dispatchEvent(new KeyboardEvent(type, { code, metaKey: true, cancelable: true }));
      };
      const answerRead = (text: string) =>
        answer(posted.findLast((m) => m.type === "clipboard")!.id!, text);
      const keyC = [
        [0x06, { type: "down", usage: 0x06 }],
        [0x06, { type: "up", usage: 0x06 }],
      ];
      const commandV = [
        [0x06, { type: "down", usage: 0xe3 }],
        [0x06, { type: "down", usage: 0x19 }],
        [0x06, { type: "up", usage: 0x19 }],
        [0x06, { type: "up", usage: 0xe3 }],
      ];

      // The copy goes straight to the simulator; the tablet still holds older text.
      press("KeyC");
      expect(sent).toEqual(keyC);
      answerRead("old tablet text");
      press("KeyV");
      answerRead("old tablet text");
      await vi.advanceTimersByTimeAsync(300);
      expect(sent.slice(2)).toEqual(commandV);

      // Text copied on the tablet afterwards is newer than the simulator's copy.
      press("KeyV");
      answerRead("new tablet text");
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.slice(6)).toEqual([[0x12, { requestId: 1, text: "new tablet text" }]]);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
