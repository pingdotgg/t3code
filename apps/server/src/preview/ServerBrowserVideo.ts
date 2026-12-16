import type { Page } from "playwright-core";

/** EXPERIMENT: live H.264 video for the browser stream instead of one JPEG per frame. */
export const VIDEO_CODEC = "avc1.640033";

export interface VideoBitrates {
  readonly motion: number;
  /** A still restarts the encoder with a key frame at this bitrate, then drops back. */
  readonly still: number;
}

export interface EncodedVideoFrame {
  readonly data: Uint8Array;
  readonly key: boolean;
  readonly codec: string;
  readonly width: number;
  readonly height: number;
}

export interface LiveVideoEncoder {
  /** Null when the encoder produced nothing for this frame. */
  readonly encode: (
    jpeg: Uint8Array,
    options: { readonly keyFrame: boolean; readonly still: boolean },
  ) => Promise<EncodedVideoFrame | null>;
  readonly close: () => Promise<void>;
}

interface EncoderWindow {
  __t3Live: {
    supported: () => Promise<boolean>;
    encode: (
      jpeg: string,
      keyFrame: boolean,
      still: boolean,
    ) => Promise<{ data: string; key: boolean; width: number; height: number } | null>;
  };
}

// WebCodecs needs a secure context; Playwright answers this origin, so nothing leaves the machine.
const ENCODER_ORIGIN = "https://t3-video-encoder.invalid/";

const encoderScript = (bitrates: VideoBitrates) => `(() => {
  const CODEC = ${JSON.stringify(VIDEO_CODEC)};
  const BITRATES = ${JSON.stringify(bitrates)};
  let encoder = null;
  let size = null;
  let chunks = [];
  let lastTimestamp = 0;
  const settings = (width, height, bitrate = BITRATES.motion) => ({
    codec: CODEC, width, height, framerate: 30, latencyMode: "realtime",
    bitrateMode: "variable", bitrate, avc: { format: "annexb" },
  });
  const configure = (width, height, bitrate) => {
    if (encoder && encoder.state !== "closed") encoder.close();
    chunks = [];
    encoder = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        chunks.push({ data, key: chunk.type === "key" });
      },
      error: () => { encoder = null; },
    });
    encoder.configure(settings(width, height, bitrate));
    size = { width, height };
  };
  window.__t3Live = {
    supported: async () =>
      typeof VideoEncoder === "function" &&
      (await VideoEncoder.isConfigSupported(settings(1280, 720))).supported === true,
    async encode(jpeg, keyFrame, still) {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(jpeg)], { type: "image/jpeg" }));
      const width = bitmap.width & ~1;
      const height = bitmap.height & ~1;
      let key = keyFrame;
      // Chromium's H.264 encoder degrades after long motion and stays degraded; a fresh one does not.
      if (still || !encoder || encoder.state !== "configured" || size.width !== width || size.height !== height) {
        configure(width, height, still ? BITRATES.still : BITRATES.motion);
        key = true;
      }
      const timestamp = Math.max(lastTimestamp + 1, Math.round(performance.now() * 1000));
      lastTimestamp = timestamp;
      const frame = new VideoFrame(bitmap, { timestamp, visibleRect: { x: 0, y: 0, width, height } });
      bitmap.close();
      encoder.encode(frame, { keyFrame: key });
      frame.close();
      await encoder.flush();
      if (still) encoder.configure(settings(width, height));
      const out = chunks;
      chunks = [];
      if (out.length === 0) return null;
      const joined = new Uint8Array(out.reduce((total, chunk) => total + chunk.data.length, 0));
      let offset = 0;
      for (const chunk of out) { joined.set(chunk.data, offset); offset += chunk.data.length; }
      return { data: joined.toBase64(), key: out[0].key, width, height };
    },
  };
})()`;

export const openLiveVideoEncoder = async (
  page: Page,
  bitrates: VideoBitrates,
): Promise<LiveVideoEncoder> => {
  try {
    await page.route(ENCODER_ORIGIN, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(ENCODER_ORIGIN);
    await page.evaluate(encoderScript(bitrates));
    const supported = await page.evaluate(() =>
      (globalThis as unknown as EncoderWindow).__t3Live.supported(),
    );
    if (!supported) throw new Error(`This browser cannot encode ${VIDEO_CODEC}.`);
  } catch (cause) {
    await page.close().catch(() => undefined);
    throw cause;
  }
  return {
    encode: async (jpeg, { keyFrame, still }) => {
      const result = await page.evaluate(
        ([jpeg, keyFrame, still]) =>
          (globalThis as unknown as EncoderWindow).__t3Live.encode(jpeg, keyFrame, still),
        [Buffer.from(jpeg).toString("base64"), keyFrame, still] as const,
      );
      return result === null
        ? null
        : {
            ...result,
            codec: VIDEO_CODEC,
            data: new Uint8Array(Buffer.from(result.data, "base64")),
          };
    },
    close: () => page.close(),
  };
};
