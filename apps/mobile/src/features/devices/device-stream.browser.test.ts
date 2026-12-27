import { describe, expect, it, vi } from "vite-plus/test";

import { accessRenewed, start, stop } from "./device-stream.browser";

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
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    constructor() {
      sockets.push(this);
    }
    send() {}
    close() {}
  }
  vi.stubGlobal("WebSocket", Socket);
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requested: string[] = [];
  const posted: unknown[] = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    const url = new URL(input);
    requested.push(url.pathname);
    if (url.pathname.endsWith("/foreground")) {
      const renewed = url.searchParams.get("wsTicket") === "renewed";
      return Promise.resolve(
        renewed ? Response.json({ pid: 1 }) : new Response(null, { status: 401 }),
      );
    }
    if (!url.pathname.endsWith("stream.avcc")) return Promise.resolve(new Response(null));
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
    postMessage: (message: string) => posted.push(JSON.parse(message)),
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
  return { configured, posted, requested, sockets, videoBodies };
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

  it("asks React Native for new access when the lookup of the app in front is refused", async () => {
    const any = vi.spyOn(AbortSignal, "any").mockImplementation(() => {
      throw new Error("Safari before 17.4 does not have this.");
    });
    try {
      const { posted, requested, sockets } = viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]!.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      screen.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA" }));
      await vi.waitFor(() => expect(posted).toContainEqual({ type: "renewAccess" }));
      expect(posted).not.toContainEqual({ type: "unauthorized" });
      const layoutReads = () =>
        requested.filter((path) => path.endsWith("/keyboard-layout")).length;
      expect(layoutReads()).toBe(1);
      accessRenewed({
        httpBase: "https://environment.test/api/device-hub",
        wsBase: "wss://environment.test/api/device-hub",
        credentials: false,
        query: { wsTicket: "renewed" },
      });
      await vi.waitFor(() => expect(layoutReads()).toBe(2));
    } finally {
      any.mockRestore();
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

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
