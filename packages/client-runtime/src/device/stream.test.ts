import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createDeviceStreamClient,
  AvccDemuxer,
  avcCodecString,
  parseSemuPacket,
  scanAccessUnit,
} from "./stream.ts";

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

describe("AvccDemuxer", () => {
  it("reassembles envelopes split across reads", () => {
    const demuxer = new AvccDemuxer();
    const bytes = new Uint8Array([
      ...envelope(1, [1, 0x64, 0x00, 0x1f]),
      ...envelope(2, [9, 9, 9]),
      ...envelope(0x7f, [0]),
      ...envelope(3, [4]),
    ]);
    const first = demuxer.push(bytes.subarray(0, 7));
    const rest = demuxer.push(bytes.subarray(7));
    const chunks = [...first, ...rest];
    expect(chunks.map((chunk) => chunk.type)).toEqual(["description", "keyframe", "delta"]);
    expect(Array.from(chunks[0]!.payload)).toEqual([1, 0x64, 0x00, 0x1f]);
    expect(Array.from(chunks[1]!.payload)).toEqual([9, 9, 9]);
  });

  it("derives the WebCodecs codec string from the avcC record", () => {
    expect(avcCodecString(new Uint8Array([1, 0x64, 0x00, 0x1f]))).toBe("avc1.64001f");
    expect(avcCodecString(new Uint8Array([1]))).toBe("avc1.42E01E");
  });
});

describe("native device stream transport", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(platform: "ios" | "android") {
    vi.useFakeTimers();
    vi.stubGlobal("VideoDecoder", vi.fn());
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
    let resolveOpened!: (socket: FakeSocket) => void;
    const waitForSocket = () =>
      new Promise<FakeSocket>((resolve) => {
        resolveOpened = resolve;
      });
    const opened = waitForSocket();
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        resolveOpened(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn(() => Promise.resolve(Response.json({})));
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "test device",
        preferMjpeg: platform === "ios",
        access: {
          httpBase: "https://environment.test/api/device-hub",
          wsBase: "wss://environment.test/api/device-hub",
          credentials: false,
          query: { wsTicket: "stream-ticket", hostId: "ssh-host" },
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      events,
    );
    return { client, opened, waitForSocket, events, fetch };
  }

  it("renews an expired Android ticket when the HTTP upgrade is rejected instead of retrying it forever", async () => {
    const { client, opened, events } = setup("android");
    client.start();
    const socket = await opened;
    socket.onclose?.({ code: 1006, reason: "" });
    expect(events.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    client.stop();
  });

  it.each(["ios", "android"] as const)(
    "keeps a restarted %s stream connected when the discarded socket closes late",
    async (platform) => {
      const { client, opened, waitForSocket, events } = setup(platform);
      client.start();
      const discarded = await opened;
      client.stop();
      const reopened = waitForSocket();
      client.start();
      const replacement = await reopened;
      replacement.onopen?.();
      if (platform === "ios") replacement.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      replacement.send.mockClear();
      events.onInputConnected.mockClear();

      discarded.onclose?.({ code: 1006, reason: "" });

      expect(events.onUnauthorized).not.toHaveBeenCalled();
      expect(events.onInputConnected).not.toHaveBeenCalled();
      expect(replacement.close).not.toHaveBeenCalled();
      client.pressButton("home");
      expect(replacement.send).toHaveBeenCalledTimes(1);
      client.stop();
      expect(replacement.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["ios", { button: "home" }, { button: "app_switcher" }],
    ["android", { type: "home" }, { type: "recents" }],
  ] as const)(
    "opens the %s app switcher on a double-tapped home button",
    async (platform, home, switcher) => {
      const { client, opened } = setup(platform);
      client.start();
      const socket = await opened;
      socket.onopen?.();
      if (platform === "ios") socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      socket.send.mockClear();

      client.pressButton("home");
      client.pressButton("home");
      client.pressButton("home");
      vi.advanceTimersByTime(1000);
      client.pressButton("home");

      const sent = socket.send.mock.calls.map(([payload]) =>
        JSON.parse(
          typeof payload === "string" ? payload : new TextDecoder().decode(payload.subarray(1)),
        ),
      );
      expect(sent).toEqual([home, switcher, home, home]);
      client.stop();
    },
  );

  it.each(["ios", "android"] as const)(
    "does not renew credentials or reconnect a stopped %s stream",
    async (platform) => {
      const { client, opened, events } = setup(platform);
      client.start();
      const socket = await opened;
      events.onInputConnected.mockClear();
      client.stop();
      socket.onclose?.({ code: 1006, reason: "" });
      expect(events.onUnauthorized).not.toHaveBeenCalled();
      expect(events.onInputConnected).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("iOS keypad protocol", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes keypad presses and releases as HID key packets", async () => {
    const packets: Uint8Array[] = [];
    let opened!: (socket: Socket) => void;
    const connected = new Promise<Socket>((resolve) => {
      opened = resolve;
    });
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      constructor() {
        opened(this);
      }
      send(packet: Uint8Array) {
        packets.push(packet);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("fetch", async () => new Response("frame"));
    const client = createDeviceStreamClient(
      {
        platform: "ios",
        deviceId: "keypad-device",
        preferMjpeg: true,
        access: {
          httpBase: "https://device.test",
          wsBase: "wss://device.test",
          credentials: false,
          query: {},
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      {
        onStatus() {},
        onScreen() {},
        onUnauthorized() {},
        onMjpegFallback() {},
        onInputConnected() {},
      },
    );
    try {
      client.start();
      const socket = await connected;
      socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const keys = [
        ["NumpadDivide", 0x54],
        ["NumpadMultiply", 0x55],
        ["NumpadSubtract", 0x56],
        ["NumpadAdd", 0x57],
        ["NumpadEnter", 0x58],
        ["Numpad1", 0x59],
        ["Numpad2", 0x5a],
        ["Numpad3", 0x5b],
        ["Numpad4", 0x5c],
        ["Numpad5", 0x5d],
        ["Numpad6", 0x5e],
        ["Numpad7", 0x5f],
        ["Numpad8", 0x60],
        ["Numpad9", 0x61],
        ["Numpad0", 0x62],
        ["NumpadDecimal", 0x63],
        ["NumpadEqual", 0x67],
        ["Digit1", 0x1e],
        ["Enter", 0x28],
      ] as const;
      for (const [code] of keys) {
        for (const phase of ["down", "up"] as const) {
          client.sendKey({ code } as KeyboardEvent, phase);
        }
      }
      const decoder = new TextDecoder();
      expect(
        packets.map((packet) => [packet[0], JSON.parse(decoder.decode(packet.subarray(1)))]),
      ).toEqual(
        keys.flatMap(([, usage]) => [
          [0x06, { type: "down", usage }],
          [0x06, { type: "up", usage }],
        ]),
      );
    } finally {
      client.stop();
    }
  });
});

describe("serve-emu frames", () => {
  it("strips the SEMU header and reads the keyframe flag and timestamp", () => {
    const buffer = new ArrayBuffer(16 + 3);
    const view = new DataView(buffer);
    view.setUint32(0, 0x53454d55);
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setBigUint64(8, 123456n);
    new Uint8Array(buffer).set([7, 8, 9], 16);
    const packet = parseSemuPacket(buffer);
    expect(packet.isKey).toBe(true);
    expect(packet.timestamp).toBe(123456);
    expect(Array.from(packet.data)).toEqual([7, 8, 9]);
  });

  it("treats a frame without the header as raw data", () => {
    const packet = parseSemuPacket(new Uint8Array([0, 0, 1, 0x65]).buffer);
    expect(packet.isKey).toBeNull();
    expect(packet.data.length).toBe(4);
  });

  it("finds the SPS and IDR NAL units in an Annex-B access unit", () => {
    const unit = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 1, 0x65, 0xaa]);
    const scanned = scanAccessUnit(unit);
    expect(scanned.isKey).toBe(true);
    expect(scanned.sps && avcCodecString(scanned.sps)).toBe("avc1.64001f");
    expect(scanAccessUnit(new Uint8Array([0, 0, 1, 0x41, 0x00])).isKey).toBe(false);
  });
});

class MjpegImage extends EventTarget {
  naturalWidth = 0;
  naturalHeight = 0;
  src = "";
  removeAttribute(name: string) {
    if (name === "src") {
      this.src = "";
      this.naturalWidth = 0;
      this.naturalHeight = 0;
    }
  }
}

function recoveryFixture(
  platform: "ios" | "android" = "ios",
  preferMjpeg = true,
  serveSimOnly = false,
) {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const decoders: Decoder[] = [];
  class Decoder {
    static isConfigSupported = vi.fn(async () => ({ supported: true }));
    state = "unconfigured";
    decodeQueueSize = 0;
    configure() {
      this.state = "configured";
    }
    reset = vi.fn(() => {
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    });
    close() {
      this.state = "closed";
    }
    decode = vi.fn();
    readonly callbacks: { output: (frame: VideoFrame) => void; error: () => void };
    constructor(callbacks: { output: (frame: VideoFrame) => void; error: () => void }) {
      this.callbacks = callbacks;
      decoders.push(this);
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const signals: AbortSignal[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (url.includes("/api?")) return Promise.resolve(Response.json({}));
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response("prime"));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            signal.addEventListener("abort", () => body.error(new Error("aborted")), {
              once: true,
            });
          },
        }),
      ),
    );
  });
  vi.stubGlobal("fetch", fetch);
  const events = {
    onStatus: vi.fn(),
    onScreen: vi.fn(),
    onUnauthorized: vi.fn(),
    onMjpegFallback: vi.fn(),
    onInputConnected: vi.fn(),
  };
  const drawImage = vi.fn();
  const image = new MjpegImage();
  const client = createDeviceStreamClient(
    {
      platform,
      preferMjpeg,
      serveSimOnly,
      deviceId: "test-device",
      access: {
        httpBase: "https://test/api/device-hub",
        wsBase: "wss://test/api/device-hub",
        credentials: true,
        query: {},
      },
    },
    { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement,
    events,
  );
  client.setMjpegImage(image as unknown as HTMLImageElement);
  const imageReady = () => {
    image.naturalWidth = 400;
    image.naturalHeight = 800;
    image.dispatchEvent(new Event("load"));
  };
  const decodedFrame = (index = decoders.length - 1) => {
    const close = vi.fn();
    decoders[index]!.callbacks.output({
      displayWidth: 400,
      displayHeight: 800,
      close,
    } as unknown as VideoFrame);
    return close;
  };
  const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 1, 0x65]).buffer;
  return {
    client,
    events,
    image,
    imageReady,
    sockets,
    signals,
    fetch,
    videoBodies,
    decoders,
    Decoder,
    drawImage,
    decodedFrame,
    sps,
  };
}

describe("shared device stream readiness and recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("streams and drives a serve-sim-only Android device over serve-sim's AVCC and input socket", async () => {
    const { client, events, fetch, sockets, videoBodies, decoders } = recoveryFixture(
      "android",
      false,
      true,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    // No MJPEG priming: Simlock serves only the AVCC stream and the input socket.
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-sim/helper/test-device/stream.avcc",
    ]);
    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-sim/helper/ws?device=test-device",
    ]);
    // Simlock adds meta (5), keep-alive (6), and lease-end (7) frames to serve-sim's envelopes.
    videoBodies[0]!.enqueue(
      new Uint8Array([
        ...envelope(5, [0x7b, 0x7d]),
        ...envelope(1, [1, 0x64, 0, 0x1f]),
        ...envelope(6, []),
        ...envelope(2, [2]),
        ...envelope(7, [0x7b, 0x7d]),
      ]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(decoders[0]!.decode).toHaveBeenCalledOnce();

    const input = sockets[0]!;
    input.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    input.onmessage?.({
      data: new Uint8Array([
        0x82,
        ...new TextEncoder().encode('{"width":1080,"height":2400,"orientation":"portrait"}'),
      ]).buffer,
    });
    expect(events.onInputConnected).toHaveBeenLastCalledWith(true, undefined);
    client.sendTouch("begin", 0.25, 0.5);
    client.pressButton("back");
    const sent = input.send.mock.calls.map(([payload]) => {
      const bytes = payload as Uint8Array;
      return [bytes[0], JSON.parse(new TextDecoder().decode(bytes.subarray(1)))];
    });
    expect(sent).toEqual([
      [0x03, { type: "begin", x: 0.25, y: 0.5 }],
      [0x04, { button: "back" }],
    ]);
    client.stop();
  });

  it("stops retrying a Simlock lease that ended and keeps its reason", async () => {
    const { client, events, fetch, sockets, videoBodies } = recoveryFixture("ios", false, true);
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const reason = [...new TextEncoder().encode('{"reason":"expired"}')];
    videoBodies[0]!.enqueue(new Uint8Array([...envelope(4, [1]), ...envelope(7, reason)]));
    videoBodies[0]!.close();
    sockets[0]!.onclose?.({ code: 4001, reason: "expired" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch.mock.calls.filter(([url]) => url.includes("stream.avcc"))).toHaveLength(1);
    expect(sockets).toHaveLength(1);
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("expired"));
    client.stop();
  });

  it("bounds the restarted AVCC feed by the first-frame window when Duo panels are cleared", async () => {
    const { client, events, fetch, sockets, videoBodies, decodedFrame } = recoveryFixture(
      "ios",
      false,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    videoBodies[0]!.enqueue(
      new Uint8Array([...envelope(1, [1, 0x64, 0, 0x1f]), ...envelope(2, [2])]),
    );
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage?.({
      data: new Uint8Array([
        0x82,
        ...new TextEncoder().encode(
          '{"width":400,"height":800,"orientation":"portrait","supportsHingeAngle":true}',
        ),
      ]).buffer,
    });
    decodedFrame();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    const panel = { present: vi.fn(() => true) };
    client.setDuoPanels({ cover: panel, inner: panel } as unknown as Parameters<
      typeof client.setDuoPanels
    >[0]);
    await vi.advanceTimersByTimeAsync(0);
    // The restarted feed's response headers never arrive.
    fetch.mockImplementation(() => new Promise<Response>(() => {}));
    client.setDuoPanels(null);
    expect(events.onStatus).toHaveBeenLastCalledWith("connecting", undefined);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
  });

  it("does not repaint a delayed JPEG seed over newer decoded video", async () => {
    const { client, videoBodies, drawImage, decodedFrame } = recoveryFixture("ios", false);
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    vi.stubGlobal(
      "createImageBitmap",
      () =>
        new Promise((resolve) => {
          resolveBitmap = resolve;
        }),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    videoBodies[0]!.enqueue(
      new Uint8Array([
        ...envelope(4, [1]),
        ...envelope(1, [1, 0x64, 0, 0x1f]),
        ...envelope(2, [2]),
      ]),
    );
    await vi.advanceTimersByTimeAsync(0);
    decodedFrame();
    const close = vi.fn();
    resolveBitmap({ width: 400, height: 800, close } as unknown as ImageBitmap);
    await vi.advanceTimersByTimeAsync(0);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    client.stop();
  });

  it("discards decoder support results and output from a previous Android socket", async () => {
    const { client, sockets, sps, events, Decoder, decoders, decodedFrame, drawImage } =
      recoveryFixture("android");
    let resolveSupport!: (support: { supported: boolean }) => void;
    Decoder.isConfigSupported.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSupport = resolve;
        }),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage?.({ data: sps });
    client.stop();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    resolveSupport({ supported: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(decoders).toHaveLength(0);
    sockets[1]!.onmessage?.({ data: sps });
    await vi.advanceTimersByTimeAsync(0);
    client.stop();
    client.start();
    events.onStatus.mockClear();
    expect(decodedFrame()).toHaveBeenCalledOnce();
    expect(drawImage).not.toHaveBeenCalled();
    expect(events.onStatus).not.toHaveBeenCalled();
    client.stop();
  });

  it("ignores an old AVCC response rejected after a new attempt is connected", async () => {
    const { client, fetch, events } = recoveryFixture("ios", false);
    let resolveResponse!: (response: Response) => void;
    fetch.mockImplementationOnce(() => Promise.resolve(new Response("prime")));
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve;
        }),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    client.stop();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    events.onStatus.mockClear();
    resolveResponse(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onUnauthorized).not.toHaveBeenCalled();
    expect(events.onStatus).not.toHaveBeenCalled();
    client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("WebRTC device streams", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    platform: "ios" | "android" = "android",
    stream: unknown = { transport: "webrtc" },
  ) {
    vi.useFakeTimers();
    // The iOS cases model an Android WebView on a plain-http origin: no WebCodecs.
    expect("VideoDecoder" in globalThis).toBe(false);
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    const videos: Video[] = [];
    class Video {
      muted = false;
      playsInline = false;
      style = { cssText: "" };
      srcObject: unknown = null;
      videoWidth = 400;
      videoHeight = 800;
      setAttribute = vi.fn();
      remove = vi.fn();
      play = vi.fn(async () => {});
      callback: (() => void) | null = null;
      requestVideoFrameCallback(callback: () => void) {
        this.callback = callback;
        return 0;
      }
      constructor() {
        videos.push(this);
      }
    }
    const peers: Peer[] = [];
    class Peer {
      iceGatheringState = "complete";
      connectionState = "connected";
      localDescription = { type: "offer", sdp: "offer-sdp" };
      ontrack: ((event: { streams: unknown[]; track: unknown }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      close = vi.fn();
      createOffer = vi.fn(async () => this.localDescription);
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      readonly config: unknown;
      constructor(config: unknown) {
        this.config = config;
        peers.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [] }) });
    vi.stubGlobal("document", { createElement: () => new Video(), body: { append: vi.fn() } });
    const viewportSources: ViewportSource[] = [];
    class ViewportSource {
      static CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        viewportSources.push(this);
      }
    }
    vi.stubGlobal("EventSource", ViewportSource);
    const pushViewport = (viewport: unknown) =>
      viewportSources.at(-1)!.onmessage?.({ data: JSON.stringify({ viewport }) });
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      Promise.resolve(
        url.includes("/api?")
          ? Response.json({ serial: "emulator-5554", stream })
          : Response.json({ type: "answer", sdp: "answer-sdp" }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onCanvasVideo: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const present = vi.fn(() => true);
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "session-1",
        access: {
          httpBase: "https://test/api/device-hub",
          wsBase: "wss://test/api/device-hub",
          credentials: true,
          query: { hostId: "eas" },
        },
      },
      { present },
      events,
    );
    const image = new MjpegImage();
    client.setMjpegImage(image as unknown as HTMLImageElement);
    return {
      client,
      events,
      fetch,
      peers,
      videos,
      sockets,
      present,
      image,
      viewportSources,
      pushViewport,
    };
  }

  const serveSim = "https://test/api/device-hub/vendor/serve-sim";
  const mjpegUrl = `${serveSim}/helper/session-1/stream.mjpeg?hostId=eas`;

  it("streams over WebRTC when serve-emu advertises it, with input that reconnects on its own", async () => {
    const { client, events, fetch, peers, videos, sockets, present } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-emu/api?device=session-1&hostId=eas",
      "https://test/api/device-hub/vendor/serve-emu/webrtc/offer?device=session-1&hostId=eas",
    ]);
    expect(peers[0]?.setRemoteDescription).toHaveBeenCalledWith({
      type: "answer",
      sdp: "answer-sdp",
    });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-emu/ws?device=session-1&video=0&hostId=eas",
    ]);
    sockets[0]!.onopen?.();
    client.pressButton("back");
    expect(sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "back" }));
    events.onStatus.mockClear();
    sockets[0]!.onclose?.({ code: 1001, reason: "going away" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets[1]?.url).toContain("video=0");
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).not.toHaveBeenCalled();
    expect(events.onStatus).not.toHaveBeenCalled();
    client.stop();
  });

  const letterboxed = {
    width: 1080,
    height: 2400,
    content: { x: 72, y: 0, width: 936, height: 2400 },
    touch: { x: 72 / 1080, y: 0, width: 936 / 1080, height: 1 },
  };

  async function streamFrame(fixture: ReturnType<typeof setup>, width: number, height: number) {
    fixture.client.start();
    await vi.advanceTimersByTimeAsync(0);
    fixture.peers.at(-1)?.ontrack?.({ streams: [{}], track: {} });
    const video = fixture.videos.at(-1)!;
    video.videoWidth = width;
    video.videoHeight = height;
    return video;
  }

  it("crops a wm size letterbox and touches where the server says the display is", async () => {
    const fixture = setup();
    const { client, events, sockets, present, viewportSources, pushViewport } = fixture;
    const video = await streamFrame(fixture, 540, 1200);
    expect(viewportSources.map((source) => source.url)).toEqual([
      "https://test/api/device-hub/t3/display-viewport?device=session-1&hostId=eas",
    ]);
    pushViewport(letterboxed);
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 468, 1200, {
      x: 36,
      y: 0,
      width: 468,
      height: 1200,
    });
    expect(events.onScreen).toHaveBeenLastCalledWith({
      width: 468,
      height: 1200,
      orientation: "portrait",
    });

    sockets[0]!.onopen?.();
    client.sendTouch("begin", 0, 0.5);
    client.sendTouch("end", 1, 0.5);
    expect(sockets[0]!.send.mock.calls.map(([payload]) => JSON.parse(payload))).toEqual([
      { type: "touch", action: "down", x: 72 / 1080, y: 0.5 },
      { type: "touch", action: "up", x: 1008 / 1080, y: 0.5 },
    ]);

    // `wm size reset` keeps the stream's size; the server pushes the change.
    pushViewport(null);
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 540, 1200);
    client.stop();
    expect(viewportSources[0]!.close).toHaveBeenCalled();
  });

  it("drops a viewport from before a reconnect when the display now fills the panel", async () => {
    const fixture = setup();
    const { client, present, pushViewport } = fixture;
    let video = await streamFrame(fixture, 540, 1200);
    pushViewport(letterboxed);
    video.callback?.();
    client.stop();
    video = await streamFrame(fixture, 540, 1200);
    // The display may have changed while stopped, so nothing is mapped or cropped before the
    // first event.
    const socket = fixture.sockets.at(-1)!;
    socket.onopen?.();
    client.sendTouch("begin", 0, 0.5);
    client.sendTouch("end", 0, 0.5);
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toEqual({
      type: "touch",
      action: "down",
      x: 0,
      y: 0.5,
    });
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 540, 1200);
    pushViewport(null);
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 540, 1200);
    client.stop();
  });

  it("reports a landscape display letterboxed in a portrait frame as landscape", async () => {
    const fixture = setup();
    const video = await streamFrame(fixture, 540, 1200);
    fixture.pushViewport({
      width: 1080,
      height: 2400,
      content: { x: 0, y: 957, width: 1080, height: 486 },
      touch: { x: 0, y: 957 / 2400, width: 1, height: 486 / 2400 },
    });
    video.callback?.();
    expect(fixture.events.onScreen).toHaveBeenLastCalledWith({
      width: 540,
      height: 243,
      orientation: "landscape_left",
    });
    fixture.client.stop();
  });

  it("retries a refused first viewport connection a few times, then shows the frame whole", async () => {
    const fixture = setup();
    const { events, viewportSources } = fixture;
    await streamFrame(fixture, 540, 1200);
    const refuse = (source: (typeof viewportSources)[number]) => {
      source.readyState = 2;
      source.onerror?.();
    };
    for (const delay of [1_000, 2_000, 4_000]) {
      refuse(viewportSources.at(-1)!);
      await vi.advanceTimersByTimeAsync(delay);
    }
    refuse(viewportSources.at(-1)!);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(viewportSources).toHaveLength(4);
    expect(events.onUnauthorized).not.toHaveBeenCalled();
    fixture.client.stop();
  });

  it("drops a crop from before a restart when the viewport stream never connects", async () => {
    const fixture = setup();
    const { present, pushViewport, viewportSources } = fixture;
    let video = await streamFrame(fixture, 540, 1200);
    pushViewport(letterboxed);
    video.callback?.();
    fixture.client.stop();
    video = await streamFrame(fixture, 540, 1200);
    for (const delay of [1_000, 2_000, 4_000, 0]) {
      const source = viewportSources.at(-1)!;
      source.readyState = 2;
      source.onerror?.();
      await vi.advanceTimersByTimeAsync(delay);
    }
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 540, 1200);
    fixture.client.stop();
  });

  it("renews access only when the viewport stream is refused with 401 or 403", async () => {
    const fixture = setup();
    const { client, events, fetch, sockets, viewportSources } = fixture;
    let viewportStatus = 503;
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation((url, init) =>
      url.includes("/t3/display-viewport")
        ? Promise.resolve(new Response(null, { status: viewportStatus }))
        : answer(url, init),
    );
    const video = await streamFrame(fixture, 540, 1200);
    video.callback?.();
    sockets[0]!.onopen?.();
    const refuse = (source: (typeof viewportSources)[number]) => {
      source.readyState = 2;
      source.onerror?.();
    };
    viewportSources[0]!.onopen?.();
    // A one-off drop after the stream worked reconnects the viewport alone.
    refuse(viewportSources[0]!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(viewportSources).toHaveLength(2);

    // A replacement the proxy cannot serve for now keeps video and input up.
    refuse(viewportSources[1]!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onUnauthorized).not.toHaveBeenCalled();
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(fixture.peers.at(-1)!.close).not.toHaveBeenCalled();
    expect(viewportSources).toHaveLength(3);

    // A stream that worked keeps retrying, every 4 s at most, however long the proxy is down.
    for (const [index, delay] of [2_000, 4_000, 4_000, 4_000].entries()) {
      refuse(viewportSources[2 + index]!);
      await vi.advanceTimersByTimeAsync(delay);
      video.callback?.();
    }
    expect(viewportSources).toHaveLength(7);
    expect(events.onUnauthorized).not.toHaveBeenCalled();

    // Refused for access: the media ticket has expired.
    viewportStatus = 401;
    refuse(viewportSources[6]!);
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onUnauthorized).toHaveBeenCalledOnce();
    client.stop();
  });

  it("retries the viewport stream when checking why it was refused hangs", async () => {
    const fixture = setup();
    const { fetch, viewportSources } = fixture;
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation((url, init) =>
      url.includes("/t3/display-viewport")
        ? new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          )
        : answer(url, init),
    );
    await streamFrame(fixture, 540, 1200);
    viewportSources[0]!.onopen?.();
    viewportSources[0]!.readyState = 2;
    viewportSources[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1_000);
    viewportSources[1]!.readyState = 2;
    viewportSources[1]!.onerror?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(viewportSources).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(viewportSources).toHaveLength(3);
    expect(fixture.events.onUnauthorized).not.toHaveBeenCalled();
    fixture.client.stop();
  });

  it("streams an iOS simulator over WebRTC instead of MJPEG when WebCodecs is missing", async () => {
    // T3 Code's own device hub reports "http" and still answers WebRTC offers.
    const iceServers = [{ urls: "turn:turn.test:3478", username: "u", credential: "c" }];
    const { client, events, fetch, peers, videos, present, image } = setup("ios", {
      transport: "http",
      h264Fps: 60,
      iceServers,
      iceTransportPolicy: "relay",
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      // The input socket primes serve-sim's capture with one aborted MJPEG request.
      mjpegUrl,
      `${serveSim}/api?device=session-1&hostId=eas`,
      `${serveSim}/helper/session-1/webrtc/offer?hostId=eas`,
    ]);
    expect(peers[0]?.config).toEqual({ iceServers, iceTransportPolicy: "relay" });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    expect(image.src).toBe("");
    client.stop();
  });

  it("drops to MJPEG at once when serve-sim refuses the iOS WebRTC offer", async () => {
    const { client, events, fetch, peers, image } = setup("ios", null);
    fetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes("/webrtc/offer")
          ? new Response(null, { status: 404 })
          : Response.json({ serial: "sim" }),
      ),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).toHaveBeenCalled();
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    client.stop();
  });

  it("falls back to MJPEG once when an iOS WebRTC attempt shows no video", async () => {
    const stream = { transport: "http" };
    const { client, events, peers, image } = setup("ios", stream);
    const imageReady = () => {
      image.naturalWidth = 400;
      image.naturalHeight = 800;
      image.dispatchEvent(new Event("load"));
    };
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    expect(peers.every((peer) => peer.close.mock.calls.length > 0)).toBe(true);
    imageReady();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    const attempts = peers.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peers).toHaveLength(attempts);
    expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());

    // A refused MJPEG image switches to WebRTC, which then fails instead of bouncing back.
    stream.transport = "webrtc";
    image.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(peers).toHaveLength(attempts + 1);
    expect(events.onMjpegFallback).toHaveBeenCalledOnce();
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
    client.stop();
  });

  it("keeps an iOS host that reports WebRTC on WebRTC for the full first-frame window", async () => {
    const { client, events, peers } = setup("ios");
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(peers.length).toBeGreaterThan(1);
    expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
    client.stop();
  });

  it("gives WebRTC and then MJPEG a full window each after the probe times out", async () => {
    const { client, events, fetch, peers, image } = setup("ios");
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      url.includes("/api?")
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            ),
          )
        : Promise.resolve(Response.json({ type: "answer", sdp: "answer-sdp" })),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(peers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
    image.naturalWidth = 400;
    image.naturalHeight = 800;
    image.dispatchEvent(new Event("load"));
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    client.stop();
  });

  it("shows the WebRTC canvas again when a restart follows an MJPEG fallback", async () => {
    const { client, events, peers, videos, present } = setup("ios", { transport: "http" });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    client.stop();
    events.onCanvasVideo.mockClear();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onCanvasVideo).toHaveBeenCalledOnce();
    const video = videos.at(-1)!;
    peers.at(-1)!.ontrack?.({ streams: [{}], track: {} });
    video.callback?.();
    expect(present).toHaveBeenLastCalledWith(video, 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    client.stop();
  });

  it.each(["http", "webrtc"])(
    "restarts the iOS WebRTC feed when Duo panels are cleared without WebCodecs (%s host)",
    async (transport) => {
      const { client, events, fetch, sockets, peers, videos, present } = setup("ios", {
        transport,
      });
      client.start();
      await vi.advanceTimersByTimeAsync(0);
      // A screen config (tag 0x82) with a hinge lets the viewer enter Duo.
      const sendScreen = (supportsPhysicalOrientation: boolean) => {
        const config = new TextEncoder().encode(
          JSON.stringify({
            width: 400,
            height: 800,
            orientation: "portrait",
            supportsHingeAngle: true,
            supportsPhysicalOrientation,
          }),
        );
        const message = new Uint8Array(1 + config.length);
        message[0] = 0x82;
        message.set(config, 1);
        sockets[0]!.onmessage?.({ data: message.buffer } as unknown as { data: string });
      };
      sendScreen(false);
      const panel = { present: vi.fn(() => true) };
      const panels = { cover: panel, inner: panel } as unknown as Parameters<
        typeof client.setDuoPanels
      >[0];
      client.setDuoPanels(panels);
      const mainOffer = `${serveSim}/helper/session-1/webrtc/offer?hostId=eas`;
      const offers = () => fetch.mock.calls.filter(([url]) => url === mainOffer).length;
      const before = offers();
      client.setDuoPanels(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(offers()).toBe(before + 1);
      present.mockClear();
      peers.at(-1)!.ontrack?.({ streams: [{}], track: {} });
      videos.at(-1)!.callback?.();
      expect(present).toHaveBeenCalledWith(videos.at(-1), 400, 800);

      // Panels installed again while the restart probes /api keep the main feed closed.
      client.setDuoPanels(panels);
      client.setDuoPanels(null);
      client.setDuoPanels(panels);
      await vi.advanceTimersByTimeAsync(0);
      expect(offers()).toBe(before + 1);

      // Panels installed again before the restarted feed's first frame keep the Duo feed streaming.
      client.setDuoPanels(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(offers()).toBe(before + 2);
      sendScreen(true);
      client.setDuoPanels(panels);
      await vi.advanceTimersByTimeAsync(0);
      peers.at(-1)!.ontrack?.({ streams: [{}], track: {} });
      for (let i = 0; i < 4; i++) {
        present.mockClear();
        videos.at(-1)!.callback?.();
        expect(present).toHaveBeenCalledWith(videos.at(-1), 400, 800);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(events.onMjpegFallback).not.toHaveBeenCalled();
      expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
      // Duo's frames are the viewer's frames, so the status does not stay connecting.
      expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
      client.stop();
    },
  );
});
