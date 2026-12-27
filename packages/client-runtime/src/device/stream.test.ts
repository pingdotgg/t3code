import type { DeviceKeyboardKeys } from "@t3tools/contracts/device";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

  it.each(["ios", "android"] as const)(
    "retries an opened %s socket before renewing a ticket rejected on the replacement",
    async (platform) => {
      const { client, opened, waitForSocket, events } = setup(platform);
      client.start();
      try {
        const socket = await opened;
        socket.onopen?.();
        socket.onclose?.({ code: 1006, reason: "" });
        expect(events.onUnauthorized).not.toHaveBeenCalled();

        const next = waitForSocket();
        await vi.advanceTimersByTimeAsync(1_000);
        const replacement = await next;
        expect(replacement.url).toBe(socket.url);
        replacement.onclose?.({ code: 1006, reason: "" });
        expect(events.onUnauthorized).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.stop();
      }
    },
  );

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

const US_KEYS: DeviceKeyboardKeys = {
  levels: [
    "abcdefghijklmnopqrstuvwxyz1234567890-=[]\\;'`,./§",
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()_+{}|:"~<>?±',
    " ".repeat(48),
  ],
  // Option+E and Option+I.
  deadKeys: { 100: " ´eéEÉ", 104: " ˆeêEÊ" },
};
const FRENCH_KEYS: DeviceKeyboardKeys = {
  levels: [
    "qbcdefghijkl,noparstuvzxyw&é\"'(§è!çà)- $ mù<;:=@",
    "QBCDEFGHIJKL?NOPARSTUVZXYW1234567890°_ *£M%>./+#",
  ],
  // The ^ key, right of P.
  deadKeys: { 38: " ^aâAÂeêEÊ" },
};

describe("iOS key protocol", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** `layout` is what the server answers: null when it cannot tell, undefined for no answer yet. */
  const connectKeyboard = async (layout?: DeviceKeyboardKeys | null) => {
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
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const layoutRequests: Array<(response: object) => void> = [];
    vi.stubGlobal("fetch", async (url: string) =>
      url.startsWith("https://device.test/keyboard-layout?device=keys-device")
        ? new Promise((resolve) => layoutRequests.push(resolve))
        : new Response("frame"),
    );
    const client = createDeviceStreamClient(
      {
        platform: "ios",
        deviceId: "keys-device",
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
    client.start();
    const socket = await connected;
    socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    /** Answers the layout request that is waiting. `status` is for an answer without a layout. */
    const readLayout = async (keys: DeviceKeyboardKeys | null, status = 200) => {
      expect(layoutRequests).toHaveLength(1);
      layoutRequests.shift()?.({ ok: status === 200, status, json: async () => keys });
      await vi.advanceTimersByTimeAsync(0);
    };
    const touch = () => {
      client.sendTouch("begin", 0.5, 0.5);
      client.sendTouch("end", 0.5, 0.5);
    };
    // Nothing is read for a stream that is only watched.
    expect(layoutRequests).toHaveLength(0);
    if (layout !== undefined) {
      touch();
      await readLayout(layout);
    }

    const decoder = new TextDecoder();
    /** What the simulator got since the last call, as "+usage" and "-usage" in hex. */
    const sent = () =>
      packets
        .splice(0)
        .filter((packet) => packet[0] === 0x06)
        .map((packet) => {
          const { type, usage } = JSON.parse(decoder.decode(packet.subarray(1)));
          return `${type === "down" ? "+" : "-"}${usage.toString(16)}`;
        });
    type Key = [
      code: string,
      character: string,
      modifiers?: ReadonlyArray<"Shift" | "Control" | "Alt" | "AltGraph">,
    ];
    const key = (phase: "down" | "up", ...[code, character, modifiers = []]: Key) => {
      client.sendKey(
        {
          code,
          key: character,
          shiftKey: modifiers.includes("Shift"),
          ctrlKey: modifiers.includes("Control"),
          altKey: modifiers.includes("Alt"),
          metaKey: false,
          getModifierState: (name: string) => name === "AltGraph" && modifiers.includes("AltGraph"),
        } as unknown as KeyboardEvent,
        phase,
      );
      return sent();
    };
    const tap = (...args: Key) => [...key("down", ...args), ...key("up", ...args)];
    return { client, key, tap, sent, touch, readLayout, layoutRequests, packets };
  };

  it("sends keys by position when the simulator's layout is unknown", async () => {
    // 401 is expired access: the stream stays up and the keys are not lost.
    for (const status of [200, 404, 401]) {
      const { client, tap, readLayout } = await connectKeyboard();
      try {
        // The first keys wait for the answer, in order.
        expect(tap("NumpadDivide", "/")).toEqual([]);
        expect(tap("KeyQ", "a")).toEqual([]);
        await readLayout(null, status);
        expect(tap("BracketLeft", "Dead")).toEqual(["+54", "-54", "+14", "-14", "+2f", "-2f"]);
        expect(tap("Backspace", "Backspace")).toEqual(["+2a", "-2a"]);
      } finally {
        client.stop();
      }
    }
  });

  it("holds the first keys of a connection until the simulator's layout is read", async () => {
    const { client, tap, sent, readLayout } = await connectKeyboard();
    try {
      expect(tap("KeyQ", "a")).toEqual([]);
      expect(tap("KeyB", "b")).toEqual([]);
      await readLayout(US_KEYS);
      expect(sent()).toEqual(["+4", "-4", "+5", "-5"]);
      expect(tap("KeyQ", "a")).toEqual(["+4", "-4"]);
    } finally {
      client.stop();
    }
  });

  it("sends a touch made while keys wait for the layout after those keys", async () => {
    const { client, tap, touch, readLayout, packets } = await connectKeyboard();
    try {
      tap("KeyB", "b");
      touch();
      expect(packets).toHaveLength(0);
      await readLayout(US_KEYS);
      expect(packets.map((packet) => packet[0] === 0x06)).toEqual([true, true, false, false]);
    } finally {
      client.stop();
    }
  });

  it("reads the layout again after a touch, without holding keys, when it moves keys", async () => {
    // The first read began at a touch, which may itself have switched the simulator's keyboard.
    const { client, tap, touch, readLayout, layoutRequests } = await connectKeyboard(FRENCH_KEYS);
    try {
      // A key in the same place on both layouts is no reason to read again.
      expect(tap("KeyE", "e")).toEqual(["+8", "-8"]);
      expect(layoutRequests).toHaveLength(0);

      // A moved key asks, and is not held. This soon after the touch, the answer is asked again.
      expect(tap("KeyA", "a")).toEqual(["+14", "-14"]);
      await readLayout(FRENCH_KEYS);
      expect(tap("KeyA", "a")).toEqual(["+14", "-14"]);
      await readLayout(US_KEYS);
      expect(tap("KeyA", "a")).toEqual(["+4", "-4"]);
      expect(layoutRequests).toHaveLength(0);

      // Once the simulator has had time to save its keyboard, one read after a touch is enough.
      touch();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tap("KeyQ", "a")).toEqual(["+4", "-4"]);
      await readLayout(US_KEYS);
      expect(tap("KeyQ", "a")).toEqual(["+4", "-4"]);
      expect(layoutRequests).toHaveLength(0);
    } finally {
      client.stop();
    }
  });

  it("types the characters of a French keyboard on a US simulator", async () => {
    const { client, key, tap } = await connectKeyboard(US_KEYS);
    try {
      expect(tap("KeyQ", "a")).toEqual(["+4", "-4"]);
      expect(tap("KeyE", "e")).toEqual(["+8", "-8"]);
      // A held key that is in the same place keeps repeating on the simulator.
      expect(key("down", "KeyE", "e")).toEqual(["+8"]);
      expect(key("up", "KeyE", "e")).toEqual(["-8"]);

      // AZERTY types digits with Shift, and the simulator without.
      expect(key("down", "ShiftLeft", "Shift", ["Shift"])).toEqual(["+e1"]);
      expect(tap("Digit1", "1", ["Shift"])).toEqual(["-e1", "+1e", "-1e", "+e1"]);
      expect(tap("KeyQ", "A", ["Shift"])).toEqual(["+4", "-4"]);
      expect(key("up", "ShiftLeft", "Shift")).toEqual(["-e1"]);

      // AltGr reports Ctrl and Alt on Windows.
      key("down", "ControlLeft", "Control", ["Control"]);
      key("down", "AltRight", "AltGraph", ["Control", "Alt", "AltGraph"]);
      expect(tap("Digit0", "@", ["Control", "Alt", "AltGraph"])).toEqual([
        "-e0",
        "-e6",
        "+e1",
        "+1f",
        "-1f",
        "-e1",
        "+e6",
        "+e0",
      ]);
      key("up", "AltRight", "AltGraph", ["Control"]);
      key("up", "ControlLeft", "Control");

      // é is its own key on AZERTY and an accent plus a letter on the simulator.
      expect(tap("Digit2", "\u00e9")).toEqual(["+e2", "+8", "-8", "-e2", "+8", "-8"]);
      expect(tap("Numpad1", "1")).toEqual(["+59", "-59"]);
      expect(tap("Space", " ", ["Shift"])).toEqual(["+2c", "-2c"]);
      // A character the simulator's layout cannot type.
      expect(tap("Backslash", "\u00b5")).toEqual(["+31", "-31"]);
    } finally {
      client.stop();
    }
  });

  it("types the characters of a US keyboard on a French simulator", async () => {
    const { client, tap } = await connectKeyboard(FRENCH_KEYS);
    try {
      expect(tap("KeyA", "a")).toEqual(["+14", "-14"]);
      expect(tap("Digit1", "1")).toEqual(["+e1", "+1e", "-1e", "-e1"]);
      expect(tap("KeyM", "m")).toEqual(["+33", "-33"]);
    } finally {
      client.stop();
    }
  });

  it("sends shortcuts by their letter with the modifiers that are held", async () => {
    const { client, key, tap } = await connectKeyboard(US_KEYS);
    try {
      expect(key("down", "ControlLeft", "Control", ["Control"])).toEqual(["+e0"]);
      expect(tap("KeyQ", "a", ["Control"])).toEqual(["+4", "-4"]);
      expect(tap("Digit1", "&", ["Control"])).toEqual(["+1e", "-1e"]);
    } finally {
      client.stop();
    }
  });

  it("leaves an accent to the simulator when its layout has it on the same key", async () => {
    const { client, tap } = await connectKeyboard(FRENCH_KEYS);
    try {
      // The simulator holds the accent, so Backspace drops it there and Enter types it.
      expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
      expect(tap("Backspace", "Backspace")).toEqual(["+2a", "-2a"]);
      expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
      expect(tap("Enter", "Enter")).toEqual(["+28", "-28"]);

      // Browsers report the letter after an accent either combined or bare.
      for (const letter of ["\u00ea", "e"]) {
        expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
        expect(tap("KeyE", letter)).toEqual(["+8", "-8"]);
      }
      // An accent that does not combine arrives with its letter.
      expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
      expect(tap("KeyB", "^b")).toEqual(["+2c", "-2c", "+5", "-5"]);
    } finally {
      client.stop();
    }
  });

  it("types an accent itself when the simulator's layout has it elsewhere", async () => {
    const { client, tap } = await connectKeyboard(US_KEYS);
    try {
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      expect(tap("KeyE", "\u00ea")).toEqual(["+e2", "+c", "-c", "-e2", "+8", "-8"]);

      // The simulator has no accent to drop, so this Backspace would delete a character.
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      expect(tap("Backspace", "Backspace")).toEqual([]);
      expect(tap("Backspace", "Backspace")).toEqual(["+2a", "-2a"]);
      // Where the browser does not combine the accent, the dead key goes by position after all.
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      expect(tap("Enter", "Enter")).toEqual(["+2f", "-2f", "+28", "-28"]);
      // US International on a US simulator: "'s", "' " and "''".
      for (const [code, key, usage] of [
        ["KeyS", "s", "16"],
        ["Space", " ", "2c"],
      ] as const) {
        expect(tap("Quote", "Dead")).toEqual([]);
        expect(tap(code, key)).toEqual(["+34", "-34", `+${usage}`, `-${usage}`]);
      }
      expect(tap("Quote", "Dead")).toEqual([]);
      expect(tap("Quote", "Dead")).toEqual(["+34", "-34", "+34", "-34"]);
      expect(tap("KeyE", "e")).toEqual(["+8", "-8"]);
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
    return { client, events, fetch, peers, videos, sockets, present, image };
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
});
