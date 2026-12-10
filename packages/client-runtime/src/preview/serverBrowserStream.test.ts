import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPreviewStreamClient,
  createPreviewStreamFling,
  previewStreamTextEdit,
  type PreviewStreamControl,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onFrame = vi.fn();
    const onControl = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl };
  };
  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });

  // A phone's viewer reconnected when taking control resized it, and the agent got the tab back.
  it("takes control back after a reconnect once the old viewer lets go", () => {
    const client = createPreviewStreamClient(
      { ...target, resumeControl: true },
      {
        onFrame: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    const socket = FakeSocket.current;
    socket.control({ ...agent, controller: "another-viewer" });
    expect(socket.sent).toEqual([]);
    socket.control({ ...agent, generation: 2 });
    socket.control({ ...agent, generation: 3 });
    expect(socket.sent).toEqual(['{"type":"takeControl"}']);
    socket.control({ ...agent, controller: "you", generation: 4 });
    expect(client.send({ type: "text", text: "typed" })).toBe(true);
    client.stop();
  });
});

describe("previewStreamTextEdit", () => {
  const backspace = [
    { type: "key", action: "down", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 },
    { type: "key", action: "up", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 },
  ];

  // Gboard composes whole words; the page saw nothing until the word was committed.
  it("types each composition change and corrects only what differs", () => {
    expect(previewStreamTextEdit("", "n")).toEqual([{ type: "text", text: "n" }]);
    expect(previewStreamTextEdit("n", "ni")).toEqual([{ type: "text", text: "i" }]);
    expect(previewStreamTextEdit("teh", "the")).toEqual([
      ...backspace,
      ...backspace,
      { type: "text", text: "he" },
    ]);
    expect(previewStreamTextEdit("hi!", "hi")).toEqual(backspace);
    expect(previewStreamTextEdit("same", "same")).toEqual([]);
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = vi.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: vi.fn(),
        onDownload,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
});

describe("createPreviewStreamFling", () => {
  const manualFrames = () => {
    const queue = new Map<number, (time: number) => void>();
    let next = 0;
    return {
      frames: {
        request: (callback: (time: number) => void) => {
          queue.set(++next, callback);
          return next;
        },
        cancel: (handle: number) => void queue.delete(handle),
      },
      run(time: number) {
        const pending = [...queue.values()];
        queue.clear();
        for (const callback of pending) callback(time);
      },
      get pending() {
        return queue.size;
      },
    };
  };

  it("keeps a fast swipe scrolling in its direction and slows to a stop", () => {
    const clock = manualFrames();
    const scrolled: Array<number> = [];
    const fling = createPreviewStreamFling((_x, y) => scrolled.push(y), clock.frames);
    fling.track(0, 20, 0);
    fling.track(0, 20, 16);
    fling.track(0, 20, 32);
    fling.release(40);
    for (let time = 56; clock.pending > 0 && time < 10_000; time += 16) clock.run(time);
    expect(scrolled.length).toBeGreaterThan(10);
    expect(scrolled.every((y) => y > 0)).toBe(true);
    expect(scrolled.at(-1)!).toBeLessThan(scrolled[0]!);
  });

  it("does not continue a swipe that stopped before the finger lifted", () => {
    const clock = manualFrames();
    const fling = createPreviewStreamFling(() => {}, clock.frames);
    fling.track(0, 30, 0);
    fling.track(0, 30, 16);
    fling.release(400);
    expect(clock.pending).toBe(0);
  });

  it("stops when the finger touches the page again", () => {
    const clock = manualFrames();
    const scrolled: Array<number> = [];
    const fling = createPreviewStreamFling((_x, y) => scrolled.push(y), clock.frames);
    fling.track(0, 40, 0);
    fling.track(0, 40, 16);
    fling.release(20);
    clock.run(36);
    fling.cancel();
    clock.run(52);
    expect(scrolled).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });
});
