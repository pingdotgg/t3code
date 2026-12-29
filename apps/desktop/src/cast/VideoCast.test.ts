// oxlint-disable effecttsgo/global-fetch -- Exercise the receiver-facing HTTP endpoint with a real independent Fetch client.
import type { VideoCastEvent } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import { CastFramer, encodePacket, type CastPacket } from "./CastChannel.ts";
import { CastReceiver } from "./CastReceiver.ts";
import { byteRange, CastStream } from "./CastStream.ts";
import { VideoCastController } from "./VideoCast.ts";

describe("Cast streaming", () => {
  it("handles open-ended, suffix and bounded ranges, including invalid requests", () => {
    expect(byteRange(undefined, 20)).toEqual({ start: 0, end: 19 });
    expect(byteRange("bytes=13-", 20)).toEqual({ start: 13, end: 19 });
    expect(byteRange("bytes=-7", 20)).toEqual({ start: 13, end: 19 });
    expect(byteRange("bytes=-99", 20)).toEqual({ start: 0, end: 19 });
    expect(byteRange("bytes=1-99", 20)).toEqual({ start: 1, end: 19 });
    for (const input of [
      "bytes=7-2",
      "bytes=20-",
      "bytes=-0",
      "bytes=-",
      "bytes=1-2,5-6",
      "bytes=9007199254740992-",
    ]) {
      expect(byteRange(input, 20)).toBeNull();
    }
  });

  it("allows the selected TV to read only the scoped resource and revokes it on close", async () => {
    const requested: number[] = [];
    const fail = vi.fn();
    const stream = new CastStream(({ id, offset, length }) => {
      requested.push(offset);
      stream.deliver(
        id,
        Uint8Array.from({ length }, (_, i) => offset + i),
      );
    }, fail);
    const url = await new Promise<string>((resolve) =>
      stream.open({ local: "127.0.0.1", address: "127.0.0.1" }, 20, "video/mp4", resolve),
    );
    try {
      expect((await fetch(new URL("/", url))).status).toBe(404);
      expect((await fetch(url + "?x")).status).toBe(404);
      expect((await fetch(url, { method: "POST" })).status).toBe(405);
      expect((await fetch(url, { method: "OPTIONS" })).status).toBe(204);
      const head = await fetch(url, { method: "HEAD" });
      expect(head.headers.get("content-length")).toBe("20");
      const invalid = await fetch(url, { headers: { Range: "bytes=20-" } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe("bytes */20");
      expect(requested).toEqual([]);
      const response = await fetch(url, { headers: { Range: "bytes=8-10" } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 8-10/20");
      expect(await response.bytes()).toEqual(new Uint8Array([8, 9, 10]));
      expect(requested).toEqual([8]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
    await expect(fetch(url)).rejects.toThrow();
  });

  it("refuses a different peer even with the exact link", async () => {
    const request = vi.fn();
    const stream = new CastStream(request, vi.fn());
    const url = await new Promise<string>((resolve) =>
      stream.open({ local: "127.0.0.1", address: "127.0.0.2" }, 20, "video/mp4", resolve),
    );
    try {
      expect((await fetch(url)).status).toBe(404);
      expect(request).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  it("cannot be steered to an arbitrary host or controlled from a different player", () => {
    const cancel = vi.fn();
    const events: VideoCastEvent[] = [];
    const send = (event: VideoCastEvent) => events.push(event);
    const controller = new VideoCastController((found) => {
      found({ address: "192.0.2.1", local: "192.0.2.2", name: "Living room" });
      return cancel;
    });
    controller.handle("one", { type: "search" }, send);
    const found = events[0];
    if (found?.type !== "receiver") throw new Error("Missing device");
    expect(found.name).toBe("Living room");
    const start = {
      type: "start",
      device: found.id,
      size: 20,
      mime: "video/mp4",
      time: 0,
    } as const;
    expect(controller.handle("other", start, send)).toBe(false);
    expect(controller.handle("one", { ...start, device: "127.0.0.1" }, send)).toBe(false);
    controller.handle("other", { type: "stop" }, send);
    expect(cancel).not.toHaveBeenCalled();
    controller.handle("one", { ...start, mime: "text/html" }, send);
    expect(events.at(-1)).toEqual({ type: "error", code: "format" });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("Cast protocol", () => {
  it("handles split headers and coalesced messages and bounds frame sizes", () => {
    const framer = new CastFramer();
    const packet = {
      source: "receiver-0",
      destination: "*",
      namespace: "receiver",
      body: { type: "RECEIVER_STATUS" },
    };
    const frame = encodePacket(packet);
    const messages: CastPacket[] = [];
    const push = (chunk: Buffer) => framer.push(chunk, (message) => messages.push(message));
    push(frame.subarray(0, 3));
    push(frame.subarray(3, 7));
    expect(messages).toEqual([]);
    push(Buffer.concat([frame.subarray(7), frame]));
    expect(messages).toEqual([packet, packet]);
    expect(() => push(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow();
  });

  function setup() {
    const channel = { send: vi.fn(), close: vi.fn() };
    const emit = vi.fn();
    const movie = {
      url: "http://192.0.2.1/unique/video.mp4",
      mime: "video/mp4",
      time: 7,
      wasRequested: () => true,
    };
    const receiver = new CastReceiver(channel, movie, emit);
    const apps = (applications: unknown[]) =>
      receiver.receive({
        namespace: "receiver",
        source: "receiver-0",
        destination: "*",
        body: { type: "RECEIVER_STATUS", status: { applications } },
      });
    const media = (status: unknown) =>
      receiver.receive({
        namespace: "media",
        source: "app",
        destination: "*",
        body: { type: "MEDIA_STATUS", status: [status] },
      });
    const app = {
      appId: "CC1AD845",
      sessionId: "owned",
      transportId: "app",
      namespaces: [{ name: "urn:x-cast:com.google.cast.media" }],
    };
    const playing = {
      playerState: "PLAYING",
      mediaSessionId: 19,
      currentTime: 8,
      media: { contentId: movie.url, duration: 42 },
    };
    receiver.ready();
    return { app, apps, playing, media, channel, receiver, emit, movie };
  }

  it("launches once, resumes at the local playhead and seeks without unpausing", () => {
    const { app, apps, channel, receiver, emit, playing, media, movie } = setup();
    try {
      apps([]);
      apps([]);
      apps([{ ...app, transportId: "provisional", namespaces: [] }]);
      apps([app]);
      apps([app]);
      const types = () => channel.send.mock.calls.map((args) => args[2].type);
      expect(types()).toEqual(["CONNECT", "GET_STATUS", "LAUNCH", "CONNECT", "LOAD"]);
      expect(channel.send).toHaveBeenLastCalledWith(
        "app",
        "media",
        expect.objectContaining({
          currentTime: 7,
          media: expect.objectContaining({ contentId: movie.url, contentType: movie.mime }),
        }),
      );
      media({ ...playing, playerState: "IDLE", loadingItemId: 1 });
      expect(emit).not.toHaveBeenCalled();
      media(playing);
      receiver.control("pause");
      media({ mediaSessionId: 19, playerState: "PAUSED", currentTime: 12 });
      expect(emit).toHaveBeenLastCalledWith({
        type: "status",
        state: "PAUSED",
        time: 12,
        duration: 42,
      });
      receiver.control("seek", 25);
      expect(channel.send).toHaveBeenLastCalledWith(
        "app",
        "media",
        expect.objectContaining({
          mediaSessionId: 19,
          type: "SEEK",
          currentTime: 25,
          resumeState: "PLAYBACK_PAUSE",
        }),
      );
      receiver.control("play");
      media({ mediaSessionId: 19, playerState: "IDLE", idleReason: "FINISHED" });
      expect(emit).toHaveBeenLastCalledWith({ type: "ended" });
    } finally {
      receiver.close();
    }
    expect(channel.send).toHaveBeenLastCalledWith(
      "receiver-0",
      "receiver",
      expect.objectContaining({ type: "STOP", sessionId: "owned" }),
    );
  });

  it("does not stop a movie that another sender took over", () => {
    const { app, apps, channel, receiver, emit, playing, media } = setup();
    try {
      apps([app]);
      media({ ...playing, mediaSessionId: 18, media: { contentId: "previous" } });
      expect(emit).not.toHaveBeenCalled();
      media(playing);
      media({ ...playing, mediaSessionId: 20, media: { contentId: "new" } });
      expect(emit).toHaveBeenLastCalledWith({ type: "ended" });
    } finally {
      receiver.close();
    }
    expect(channel.send.mock.calls.some((args) => args[2].type === "STOP")).toBe(false);
    expect(channel.close).toHaveBeenCalledOnce();
  });
});
