import type { DeviceKeyboardKeys } from "@t3tools/contracts/device";
import type { DeviceHubAccess } from "./hubAccess.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createDeviceStreamClient,
  AvccDemuxer,
  avcCodecString,
  parseSemuPacket,
  scanAccessUnit,
  type DeviceStreamEvents,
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
  ],
  deadKeys: { 104: " ˆeêEÊ" },
};
const FRENCH_KEYS: DeviceKeyboardKeys = {
  levels: [
    "qbcdefghijkl,noparstuvzxyw&é\"'(§è!çà)- $ mù<;:=@",
    "QBCDEFGHIJKL?NOPARSTUVZXYW1234567890°_ *£M%>./+#",
  ],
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

  let lastPid = 0;
  const connectKeyboard = async (initialKeys: DeviceKeyboardKeys | null) => {
    type Keys = DeviceKeyboardKeys | null;
    let keys: Keys | Promise<Keys> = initialKeys;
    const pid = (lastPid += 1);
    let foregroundPid = pid;
    const packets: Uint8Array[] = [];
    let packetSent = () => {};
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
        packetSent();
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    let answerLayout!: () => void;
    const layoutAsked = new Promise<void>((resolve) => {
      answerLayout = resolve;
    });
    let ticket = "first";
    const createAccess = () => ({
      httpBase: "https://device.test",
      wsBase: "wss://device.test",
      credentials: false,
      query: { wsTicket: ticket },
    });
    const onUnauthorized = vi.fn();
    const renewAccess = vi.fn<NonNullable<DeviceStreamEvents["renewAccess"]>>(async () =>
      createAccess(),
    );
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      const isForeground = url.pathname.endsWith("/helper/keypad-device/foreground");
      const isLayout =
        url.pathname === "/keyboard-layout" && url.searchParams.get("device") === "keypad-device";
      if (!isForeground && !isLayout) return new Response("frame");
      if (url.searchParams.get("wsTicket") !== ticket) return new Response(null, { status: 401 });
      if (!isForeground) await layoutAsked;
      const answer = isForeground ? { pid: foregroundPid } : await keys;
      // Reading a real body takes timers, which these tests move by hand.
      return { status: 200, json: async () => answer };
    });
    const client = createDeviceStreamClient(
      {
        platform: "ios",
        deviceId: "keypad-device",
        preferMjpeg: true,
        access: createAccess(),
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      {
        onStatus() {},
        onScreen() {},
        onUnauthorized,
        renewAccess,
        onMjpegFallback() {},
        onInputConnected() {},
      },
    );
    client.start();
    const socket = await connected;
    const setInputAvailable = (available: boolean) => {
      const config = JSON.stringify({
        width: 1,
        height: 1,
        orientation: "portrait",
        inputUnavailable: !available,
      });
      socket.onmessage?.({ data: Uint8Array.of(0x82, ...new TextEncoder().encode(config)).buffer });
    };
    socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    /** Sends one key event and returns the packets it caused, as "+usage" and "-usage" in hex. */
    const key = (
      phase: "down" | "press" | "up",
      code: string,
      character: string,
      held: ReadonlyArray<string> = [],
    ) => {
      packets.length = 0;
      client.sendKey(
        {
          code,
          key: character,
          shiftKey: held.includes("Shift"),
          ctrlKey: held.includes("Control"),
          altKey: held.includes("Alt"),
          metaKey: held.includes("Meta"),
          isComposing: held.includes("Composing"),
          repeat: held.includes("Repeat"),
          getModifierState: (name: string) => held.includes(name),
        } as KeyboardEvent,
        phase,
      );
      return readPackets();
    };
    const readPackets = () =>
      packets.map((packet) => {
        if (packet[0] === 0x03) return "touch";
        expect(packet[0]).toBe(0x06);
        const { type, usage } = JSON.parse(new TextDecoder().decode(packet.subarray(1)));
        return `${type === "down" ? "+" : "-"}${usage.toString(16)}`;
      });
    /** Waits for the packets that a layout lookup holds back. */
    const expectPackets = async (expected: ReadonlyArray<string>) => {
      await new Promise<void>((resolve) => {
        packetSent = () => {
          if (packets.length >= expected.length) resolve();
        };
        packetSent();
      });
      expect(readPackets()).toEqual(expected);
    };
    const tap = (code: string, character: string, held?: ReadonlyArray<string>) => [
      ...key("down", code, character, held),
      ...key("up", code, character, held),
    ];
    client.sendTouch("begin", 0, 0);
    expect(readPackets()).toEqual(["touch"]);
    expect(key("down", "Enter", "Enter")).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(key("up", "Enter", "Enter")).toEqual([]);
    client.sendTouch("end", 0, 0);
    expect(readPackets()).toEqual([]);
    answerLayout();
    await expectPackets(["+28", "-28"]);
    vi.advanceTimersByTime(100);
    expect(readPackets()).toEqual(["+28", "-28", "touch"]);
    vi.advanceTimersByTime(200);
    // The touch could have opened another app.
    expect(tap("Tab", "Tab")).toEqual([]);
    await expectPackets(["+2b", "-2b"]);
    const bringToFront = (app: number) => {
      foregroundPid = app;
    };
    const openApp = (app: number) => {
      bringToFront(app);
      vi.advanceTimersByTime(200);
      client.sendTouch("begin", 0, 0);
    };
    const setKeys = (changed: Keys | Promise<Keys>) => {
      keys = changed;
    };
    const expireTicket = () => {
      ticket = `${ticket}-renewed`;
    };
    return {
      client,
      key,
      tap,
      readPackets,
      expectPackets,
      setInputAvailable,
      bringToFront,
      openApp,
      setKeys,
      pid,
      createAccess,
      expireTicket,
      onUnauthorized,
      renewAccess,
    };
  };

  it("sends the keypad and named keys by position", async () => {
    const { client, tap, expectPackets } = await connectKeyboard(US_KEYS);
    try {
      for (const [code, character, usage] of [
        ["NumpadDivide", "/", "54"],
        ["NumpadMultiply", "*", "55"],
        ["NumpadSubtract", "-", "56"],
        ["NumpadAdd", "+", "57"],
        ["Numpad1", "1", "59"],
        ["Numpad2", "2", "5a"],
        ["Numpad3", "3", "5b"],
        ["Numpad4", "4", "5c"],
        ["Numpad5", "5", "5d"],
        ["Numpad6", "6", "5e"],
        ["Numpad7", "7", "5f"],
        ["Numpad8", "8", "60"],
        ["Numpad9", "9", "61"],
        ["Numpad0", "0", "62"],
        ["NumpadDecimal", ".", "63"],
        ["NumpadEqual", "=", "67"],
      ] as const) {
        expect(tap(code, character)).toEqual([`+${usage}`, `-${usage}`]);
      }
      expect(tap("NumpadDecimal", ",")).toEqual(["+36", "-36"]);
      expect(tap("NumpadEnter", "Enter")).toEqual(["+58", "-58"]);
      // Enter can open an app, so the next key waits for the app in front.
      expect(tap("Enter", "Enter")).toEqual([]);
      await expectPackets(["+28", "-28"]);
    } finally {
      client.stop();
    }
  });

  it("sends touches at once on a slow computer", async () => {
    const { client, readPackets } = await connectKeyboard(US_KEYS);
    try {
      vi.advanceTimersByTime(200);
      const before = readPackets().length;
      let now = 1_000_000;
      vi.spyOn(performance, "now").mockImplementation(() => (now += 5));
      client.sendTouch("begin", 0, 0);
      client.sendTouch("move", 0.5, 0.5);
      client.sendTouch("end", 0.5, 0.5);
      expect(readPackets().slice(before)).toEqual(["touch", "touch", "touch"]);
    } finally {
      client.stop();
      vi.restoreAllMocks();
    }
  });

  it("counts slow sends in the pause before a touch", async () => {
    const { client, tap, readPackets, expectPackets, openApp } = await connectKeyboard(US_KEYS);
    try {
      const getTime = performance.now.bind(performance);
      const { send } = WebSocket.prototype;
      let delay = 0;
      vi.spyOn(performance, "now").mockImplementation(() => getTime() + delay);
      vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, packet) {
        delay += 20;
        send.call(this, packet);
      });
      openApp((lastPid += 1));
      tap("KeyA", "a");
      vi.advanceTimersByTime(50);
      client.sendTouch("end", 0, 0);
      await expectPackets(["+4", "-4"]);
      vi.advanceTimersByTime(10);
      expect(readPackets()).toEqual(["+4", "-4", "touch"]);
    } finally {
      client.stop();
      vi.restoreAllMocks();
    }
  });

  it("types another layout's characters on US keys", async () => {
    const { client, key, tap, readPackets, expectPackets, setInputAvailable } =
      await connectKeyboard(US_KEYS);
    try {
      expect(tap("KeyQ", "a")).toEqual(["+4", "-4"]);

      key("down", "ControlLeft", "Control", ["Control"]);
      expect(tap("KeyQ", "a", ["Control"])).toEqual(["+4", "-4"]);
      expect(tap("Digit1", "&", ["Control"])).toEqual(["+1e", "-1e"]);
      expect(key("up", "ControlLeft", "Control")).toEqual(["-e0"]);
      // macOS fires no keyup for a key pressed with Cmd.
      expect(key("down", "KeyQ", "a", ["Meta"])).toEqual(["+e3", "+4", "-4"]);

      expect(key("down", "BracketLeft", "Dead")).toEqual([]);
      expect(key("down", "KeyE", "e")).toEqual([]);
      key("press", "KeyE", "\u00ea");
      await expectPackets(["-e3", "+e2", "+c", "-c", "-e2", "+8", "-8"]);
      expect(key("down", "KeyE", "\u00ea", ["Repeat"])).toEqual([]);
      expect(key("down", "KeyE", "e", ["Repeat"])).toEqual([]);
      expect(key("up", "KeyE", "e")).toEqual([]);

      expect(key("down", "KeyE", "e")).toEqual(["+8"]);
      expect(tap("Digit2", "\u00ea")).toEqual(["+e2", "+c", "-c", "-8", "-e2", "+8"]);
      expect(key("up", "KeyE", "e")).toEqual(["-8"]);

      key("down", "ShiftLeft", "Shift", ["Shift"]);
      expect(key("down", "Comma", ".", ["Shift"])).toEqual(["-e1", "+37"]);
      expect(key("up", "Comma", ".", ["Shift"])).toEqual(["-37", "+e1"]);
      key("down", "ShiftRight", "Shift", ["Shift"]);
      expect(key("up", "ShiftLeft", "Shift", ["Shift"])).toEqual(["-e1"]);
      expect(tap("KeyQ", "A", ["Shift"])).toEqual(["+4", "-4"]);
      expect(tap("Space", " ", ["Shift"])).toEqual(["+2c", "-2c"]);
      expect(key("up", "ShiftRight", "Shift")).toEqual(["-e5"]);

      // Windows reports AltGr as Ctrl and Alt too.
      key("down", "ControlLeft", "Control", ["Control"]);
      key("down", "AltRight", "AltGraph", ["Control", "Alt", "AltGraph"]);
      expect(key("down", "Digit0", "@", ["Control", "Alt", "AltGraph"])).toEqual([
        "-e0",
        "-e6",
        "+e1",
        "+1f",
      ]);
      expect(key("up", "Digit0", "@", ["Control", "Alt", "AltGraph"])).toEqual([
        "-1f",
        "-e1",
        "+e6",
      ]);
      expect(key("up", "AltRight", "AltGraph")).toEqual(["-e6"]);

      key("down", "ShiftLeft", "Shift", ["Shift"]);
      key("down", "KeyQ", "A", ["Shift"]);
      setInputAvailable(false);
      expect(key("up", "KeyQ", "A", ["Shift"])).toEqual([]);
      expect(key("up", "ShiftLeft", "Shift")).toEqual([]);
      expect(tap("KeyW", "z")).toEqual([]);
      setInputAvailable(true);
      expect(readPackets()).toEqual(["-e1", "-4"]);

      key("down", "ShiftLeft", "Shift", ["Shift"]);
      expect(key("down", "KeyQ", "A", ["Shift"])).toEqual(["+4"]);
      client.releaseKeys();
      expect(readPackets()).toEqual(["+4", "-4", "-e1"]);
    } finally {
      client.stop();
    }
  });

  it("types on the keys of the simulator's own layout", async () => {
    const { client, key, tap, readPackets, expectPackets } = await connectKeyboard(FRENCH_KEYS);
    try {
      expect(tap("KeyA", "a")).toEqual(["+14", "-14"]);
      expect(tap("Digit1", "1")).toEqual(["+e1", "+1e", "-1e", "-e1"]);
      expect(tap("KeyE", "\u00e9")).toEqual(["+1f", "-1f"]);
      expect(tap("KeyE", "\u00ea")).toEqual(["+2f", "-2f", "+8", "-8"]);
      // An iPhone reports an accent that does not combine together with the next key.
      expect(tap("KeyB", "^b")).toEqual(["+2f", "-2f", "+2c", "-2c", "+5", "-5"]);
      key("down", "ControlLeft", "Control", ["Control"]);
      expect(tap("Semicolon", "\u00ea", ["Control"])).toEqual(["+33", "-33"]);
      expect(key("up", "ControlLeft", "Control")).toEqual(["-e0"]);

      vi.stubGlobal("navigator", { platform: "Linux x86_64" });
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      expect(key("down", "KeyB", "b")).toEqual([]);
      client.typeText("^b");
      expect(readPackets()).toEqual(["+2f", "-2f", "+2c", "-2c", "+5", "-5"]);
      expect(key("up", "KeyB", "b")).toEqual([]);

      vi.stubGlobal("navigator", { platform: "MacIntel" });
      for (const typed of ["\u00ea", "e"]) {
        expect(tap("BracketLeft", "Dead")).toEqual([]);
        expect(key("down", "KeyE", "e")).toEqual([]);
        expect(key("press", "KeyE", typed)).toEqual([
          "+2f",
          "-2f",
          "+8",
          ...(typed === "e" ? [] : ["-8"]),
        ]);
        key("up", "KeyE", "e");
      }
      // Losing focus drops the accent.
      tap("BracketLeft", "Dead");
      client.releaseKeys();
      tap("KeyE", "e");
      await expectPackets(["+8", "-8"]);
      tap("BracketLeft", "Dead");
      expect(tap("KeyB", "^b")).toEqual([]);
      expect(tap("KeyE", "\u00ea", ["Composing"])).toEqual([]);
      expect(tap("Backspace", "Backspace", ["Composing"])).toEqual([]);
      tap("BracketLeft", "Dead");
      expect(tap("Backspace", "Backspace")).toEqual(["+2a", "-2a"]);
      key("down", "AltLeft", "Alt", ["Alt"]);
      expect(key("down", "KeyA", "a", ["Alt"])).toEqual(["-e2", "+14"]);
      expect(key("up", "AltLeft", "Alt")).toEqual(["-14"]);
    } finally {
      client.stop();
    }
  });

  it("types on the layout each app got its first key with", async () => {
    const {
      client,
      key,
      tap,
      readPackets,
      expectPackets,
      setInputAvailable,
      bringToFront,
      openApp,
      setKeys,
      pid,
    } = await connectKeyboard(FRENCH_KEYS);
    const newApp = (lastPid += 1);
    const newerApp = (lastPid += 1);
    const expectTyped = async (packets: ReadonlyArray<string>) => {
      expect(readPackets()).toEqual([]);
      await expectPackets(packets);
    };
    try {
      setKeys(US_KEYS);
      openApp(pid);
      tap("KeyA", "a");
      await expectTyped(["+14", "-14"]);
      openApp(newApp);
      tap("KeyA", "a");
      await expectTyped(["+4", "-4"]);

      setKeys(FRENCH_KEYS);
      openApp(newApp);
      tap("KeyA", "a");
      await expectTyped(["+4", "-4"]);

      // Spotlight opens an app without a touch.
      expect(key("down", "Enter", "Enter")).toEqual(["+28"]);
      bringToFront(pid);
      expect(key("down", "KeyA", "a")).toEqual([]);
      expect(key("up", "Enter", "Enter")).toEqual(["-28"]);
      await expectPackets(["-28", "+14"]);
      expect(key("up", "KeyA", "a")).toEqual(["-14"]);

      expect(key("down", "Enter", "Enter", ["Shift"])).toEqual(["+e1", "+28"]);
      expect(key("down", "KeyA", "A", ["Shift"])).toEqual([]);
      client.releaseKeys();
      expect(readPackets()).toEqual(["-28", "-e1"]);
      await expectPackets(["-28", "-e1", "+e1", "+14", "-14", "-e1"]);

      // The same while Enter still waits, so it goes down with its release already waiting.
      openApp(pid);
      key("down", "Enter", "Enter");
      key("down", "KeyA", "a");
      key("up", "Enter", "Enter");
      expect(key("up", "KeyA", "a")).toEqual([]);
      await expectPackets(["+28", "-28", "+14", "-14"]);
      openApp(pid);
      key("down", "Enter", "Enter", ["Shift"]);
      expect(key("down", "KeyA", "A", ["Shift"])).toEqual([]);
      client.releaseKeys();
      await expectPackets(["+e1", "+28", "-28", "-e1", "+e1", "+14", "-14", "-e1"]);

      // iOS saves a keyboard picked just before the first key only once it gets a character.
      setKeys(US_KEYS);
      openApp(newerApp);
      // CapsLock is not sent, so the app has no layout yet when the user picks another keyboard.
      setKeys(FRENCH_KEYS);
      tap("CapsLock", "CapsLock");
      await vi.advanceTimersByTimeAsync(0);
      setKeys(US_KEYS);
      openApp(newerApp);
      key("down", "ShiftLeft", "Shift", ["Shift"]);
      await expectTyped(["+e1"]);
      // iOS does not get these characters, so its setting is still the old one.
      client.typeText("\u4e2d");
      expect(tap("", "\u4e2d", ["Shift"])).toEqual([]);
      await vi.advanceTimersByTimeAsync(0);
      setInputAvailable(false);
      expect(tap("KeyA", "A", ["Shift"])).toEqual([]);
      await vi.advanceTimersByTimeAsync(0);
      setInputAvailable(true);
      setKeys(FRENCH_KEYS);
      expect(tap("KeyA", "A", ["Shift"])).toEqual(["+4", "-4"]);
      key("up", "ShiftLeft", "Shift");
      await vi.advanceTimersByTimeAsync(0);
      expect(tap("KeyA", "a", ["Control"])).toEqual(["+e0", "+14", "-14"]);
      key("up", "ControlLeft", "Control");
      openApp(newerApp);
      tap("KeyA", "a");
      await expectTyped(["+14", "-14"]);
    } finally {
      client.stop();
    }
  });

  it("reads a new app's layout after the stream's ticket expired", async () => {
    const {
      client,
      key,
      tap,
      expectPackets,
      bringToFront,
      openApp,
      setKeys,
      pid,
      createAccess,
      expireTicket,
      onUnauthorized,
      renewAccess,
    } = await connectKeyboard(US_KEYS);
    try {
      expireTicket();
      renewAccess.mockImplementationOnce(async () => ({
        ...createAccess(),
        httpBase: "https://relay.test",
      }));
      openApp((lastPid += 1));
      tap("KeyA", "q");
      await expectPackets(["+14", "-14"]);
      expect(renewAccess).toHaveBeenCalledOnce();
      expect(onUnauthorized).not.toHaveBeenCalled();

      // The new access can go over another connection, and the apps keep their layouts.
      setKeys(FRENCH_KEYS);
      openApp(pid);
      tap("KeyA", "q");
      await expectPackets(["+14", "-14"]);

      const us = ["+14", "-14"];
      const french = ["+4", "-4"];
      const compose = () => {
        key("down", "KeyA", "q", ["Composing"]);
        client.typeText("q");
      };
      for (const { typeQ, keys, packets, nextPackets } of [
        { typeQ: () => tap("KeyA", "q"), keys: FRENCH_KEYS, packets: us, nextPackets: french },
        { typeQ: compose, keys: US_KEYS, packets: french, nextPackets: us },
      ]) {
        // Without new access, typing goes on with the layout it had.
        expireTicket();
        renewAccess.mockResolvedValueOnce(null);
        renewAccess.mockResolvedValueOnce(null);
        openApp((lastPid += 1));
        typeQ();
        await expectPackets(packets);
        expect(onUnauthorized).not.toHaveBeenCalled();

        // Typing asks again, without a tap.
        setKeys(keys);
        await vi.advanceTimersByTimeAsync(0);
        expect(tap("KeyA", "q")).toEqual(nextPackets);
      }

      // Its answer is not for the app that Enter opens meanwhile.
      expireTicket();
      renewAccess.mockResolvedValueOnce(null);
      renewAccess.mockResolvedValueOnce(null);
      openApp((lastPid += 1));
      tap("KeyA", "q");
      let answer!: (keys: DeviceKeyboardKeys) => void;
      setKeys(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await expectPackets(["+14", "-14"]);
      await vi.advanceTimersByTimeAsync(0);
      key("down", "Enter", "Enter");
      key("up", "Enter", "Enter");
      bringToFront(pid);
      tap("KeyA", "q");
      await expectPackets(["+14", "-14"]);
      answer(FRENCH_KEYS);
      await vi.advanceTimersByTimeAsync(0);
      expect(tap("KeyA", "q")).toEqual(["+14", "-14"]);
    } finally {
      client.stop();
    }
  });

  it("types without a slow access renewal, and the next app uses it once it arrived", async () => {
    const {
      client,
      tap,
      expectPackets,
      openApp,
      setKeys,
      createAccess,
      expireTicket,
      renewAccess,
    } = await connectKeyboard(US_KEYS);
    const timeouts: AbortController[] = [];
    let timerStarted = () => {};
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const timeout = new AbortController();
      timeouts.push(timeout);
      timerStarted();
      return timeout.signal;
    });
    try {
      expireTicket();
      let renew!: (access: DeviceHubAccess) => void;
      const renewal = new Promise<DeviceHubAccess>((resolve) => {
        renew = resolve;
      });
      const renewalAsked = new Promise<void>((resolve) => {
        renewAccess.mockImplementationOnce(() => {
          resolve();
          return renewal;
        });
      });
      openApp((lastPid += 1));
      tap("KeyA", "q");
      await renewalAsked;
      const layoutLookup = new Promise<void>((resolve) => {
        timerStarted = resolve;
      });
      timeouts[0]!.abort();
      await layoutLookup;
      // It asks for the same renewal before its own time runs out.
      await vi.advanceTimersByTimeAsync(0);
      timeouts[1]!.abort();
      await expectPackets(["+14", "-14"]);

      renew(createAccess());
      await vi.advanceTimersByTimeAsync(0);
      setKeys(FRENCH_KEYS);
      openApp((lastPid += 1));
      tap("KeyA", "q");
      await expectPackets(["+4", "-4"]);
      expect(renewAccess).toHaveBeenCalledOnce();
    } finally {
      client.stop();
      vi.restoreAllMocks();
    }
  });

  it("keeps key positions for a simulator whose layout is not known", async () => {
    const { client, key, tap, readPackets, expectPackets, openApp, setKeys } =
      await connectKeyboard(null);
    try {
      expect(tap("KeyQ", "a")).toEqual(["+14", "-14"]);
      expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
      expect(key("down", "KeyE", "e")).toEqual(["+8"]);
      key("up", "KeyE", "e");

      const accentOrders = [
        () => [...key("down", "KeyE", "e"), ...key("press", "KeyE", "\u00ea")],
        () => {
          key("down", "KeyE", "e");
          client.typeText("\u00ea");
          return readPackets();
        },
        // WebKit
        () => {
          const before = readPackets().length;
          client.typeText("\u00ea");
          return [...readPackets().slice(before), ...key("down", "KeyE", "e")];
        },
      ];
      for (const typeAccentedE of accentOrders) {
        setKeys(US_KEYS);
        openApp((lastPid += 1));
        tap("KeyQ", "a");
        await expectPackets(["+4", "-4"]);
        // This key goes down before the app's layout is asked for.
        setKeys(null);
        openApp((lastPid += 1));
        expect(tap("BracketLeft", "Dead")).toEqual([]);
        expect(typeAccentedE()).toEqual([]);
        key("up", "KeyE", "e");
        await expectPackets(["+2f", "-2f", "+8", "-8"]);

        // The text field also reports accents whose keys already went out by position.
        expect(tap("BracketLeft", "Dead")).toEqual(["+2f", "-2f"]);
        expect(key("down", "KeyE", "e", ["Composing"])).toEqual(["+8"]);
        client.typeText("\u00ea");
        expect(readPackets()).toEqual(["+8"]);
        expect(key("up", "KeyE", "e")).toEqual(["-8"]);

        // The lookup for "a" ends between the dead key and its letter.
        openApp((lastPid += 1));
        expect(tap("KeyQ", "a")).toEqual([]);
        expect(tap("BracketLeft", "Dead")).toEqual([]);
        await expectPackets(["+14", "-14", "+2f", "-2f"]);
        expect(typeAccentedE()).toEqual(["+8", "-8"]);
        expect(key("up", "KeyE", "e")).toEqual([]);

        setKeys(US_KEYS);
        openApp((lastPid += 1));
        expect(tap("BracketLeft", "Dead")).toEqual([]);
        expect(typeAccentedE()).toEqual([]);
        key("up", "KeyE", "e");
        await expectPackets(["+e2", "+c", "-c", "-e2", "+8", "-8"]);
      }

      // The second dead key types the first one's accent, then waits for the letter.
      setKeys(null);
      openApp((lastPid += 1));
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      expect(tap("BracketLeft", "Dead")).toEqual([]);
      client.typeText("^");
      expect(tap("KeyE", "e")).toEqual([]);
      client.typeText("\u00ea");
      await expectPackets(["+2f", "-2f", "+2f", "-2f", "+8", "-8"]);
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
    client.sendKey(
      { code: "KeyB", key: "^b", getModifierState: () => false } as unknown as KeyboardEvent,
      "down",
    );
    expect(sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "text", text: "^b" }));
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
