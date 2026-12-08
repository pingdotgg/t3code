// @effect-diagnostics nodeBuiltinImport:off -- Builds PNG headers with zlib's CRC.
import * as NodeZlib from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  reply: undefined as string | null | undefined,
  rendererFails: false,
  rendererSilent: false,
  windows: [] as Array<{ destroyed: boolean }>,
  createFromBuffer: vi.fn(),
}));

vi.mock("electron", () => ({
  nativeImage: { createFromBuffer: electron.createFromBuffer },
  BrowserWindow: class {
    destroyed = false;
    private listener: ((event: unknown, reply?: string | null) => void) | undefined;
    private failure?: () => void;
    webContents = {
      ipc: { on: (_channel: string, listener: typeof this.listener) => (this.listener = listener) },
      send: () => queueMicrotask(() => this.listener?.({}, electron.reply)),
      once: (event: string, listener: () => void) => {
        if (event === "render-process-gone") this.failure = listener;
      },
    };
    constructor() {
      electron.windows.push(this);
    }
    loadURL() {
      if (!electron.rendererSilent) {
        queueMicrotask(() => (electron.rendererFails ? this.failure?.() : this.listener?.({})));
      }
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));

import { resizeLinuxCapture } from "./linuxCaptureSession.ts";

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(body));
  return Buffer.concat([length, body, crc]);
}

function pngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    // Colour metadata must not send a capture back to the main-process decoder.
    chunk("cHRM", Buffer.alloc(32)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("resizeLinuxCapture", () => {
  beforeEach(() => {
    electron.reply = undefined;
    electron.rendererFails = false;
    electron.rendererSilent = false;
    electron.windows = [];
    electron.createFromBuffer.mockReset();
  });

  it("shrinks an oversized capture in a hidden renderer, not on the main process", async () => {
    electron.reply = `data:image/png;base64,${Buffer.from("shrunk").toString("base64")}`;
    await expect(resizeLinuxCapture(pngHeader(3840, 2160))).resolves.toEqual(Buffer.from("shrunk"));
    expect(electron.createFromBuffer).not.toHaveBeenCalled();
    expect(electron.windows.map((window) => window.destroyed)).toEqual([true]);
  });

  it("keeps the renderer's empty and already-fits answers", async () => {
    const png = pngHeader(3840, 2160);
    electron.reply = null;
    await expect(resizeLinuxCapture(png)).resolves.toBe(png);
    electron.reply = "";
    await expect(resizeLinuxCapture(png)).rejects.toThrow("The window screenshot is empty.");
    expect(electron.createFromBuffer).not.toHaveBeenCalled();
  });

  it("falls back to nativeImage when the renderer fails", async () => {
    electron.rendererFails = true;
    electron.createFromBuffer.mockReturnValue({
      isEmpty: () => false,
      getSize: () => ({ width: 3840, height: 2160 }),
      resize: () => ({ toPNG: () => Buffer.from("fallback") }),
    });
    await expect(resizeLinuxCapture(pngHeader(3840, 2160))).resolves.toEqual(
      Buffer.from("fallback"),
    );
  });

  it("falls back to nativeImage when the renderer never replies", async () => {
    vi.useFakeTimers();
    try {
      electron.rendererSilent = true;
      electron.createFromBuffer.mockReturnValue({
        isEmpty: () => false,
        getSize: () => ({ width: 3840, height: 2160 }),
        resize: () => ({ toPNG: () => Buffer.from("fallback") }),
      });
      const result = resizeLinuxCapture(pngHeader(3840, 2160));
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(result).resolves.toEqual(Buffer.from("fallback"));
      expect(electron.windows.map((window) => window.destroyed)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps captures that already fit on the existing path", async () => {
    const png = pngHeader(1920, 1080);
    electron.createFromBuffer.mockReturnValue({
      isEmpty: () => false,
      getSize: () => ({ width: 1920, height: 1080 }),
    });
    await expect(resizeLinuxCapture(png)).resolves.toBe(png);
    expect(electron.windows).toEqual([]);
  });
});
