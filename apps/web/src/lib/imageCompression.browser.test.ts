import { describe, expect, it, vi } from "vite-plus/test";
import {
  createComposerImageThumbnail,
  prepareImageForAttachment,
  startImageResize,
} from "./imageCompression";

async function makeImage(
  colorSpace: PredefinedColorSpace,
  fill: string,
  type: string,
): Promise<File> {
  const canvas = new OffscreenCanvas(2400, 1600);
  const context = canvas.getContext("2d", { colorSpace });
  if (!context) throw new Error("no 2d context");
  context.fillStyle = fill;
  context.fillRect(0, 0, 2400, 1600);
  const blob = await canvas.convertToBlob({ type, quality: 0.95 });
  return new File([blob], `shot.${type.slice(6)}`, { type });
}

/** `raw` ignores any embedded profile, as a reader without color management would. */
async function readPixel(file: Blob, raw = false): Promise<number[]> {
  const bitmap = await createImageBitmap(file, { colorSpaceConversion: raw ? "none" : "default" });
  const colorSpace = raw ? "srgb" : "display-p3";
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("2d", { colorSpace });
  if (!context) throw new Error("no 2d context");
  context.drawImage(bitmap, 0, 0, 1, 1);
  bitmap.close();
  return Array.from(context.getImageData(0, 0, 1, 1, { colorSpace }).data.slice(0, 3));
}

async function expectSameColors(actual: Blob, expected: Blob) {
  expectNear(await readPixel(actual), await readPixel(expected));
  expectNear(await readPixel(actual, true), await readPixel(expected, true));
}

function expectNear(actual: number[], expected: number[]) {
  expected.forEach((channel, index) =>
    expect(Math.abs(actual[index]! - channel)).toBeLessThanOrEqual(2),
  );
}

describe("prepareImageForAttachment encoding", () => {
  // Main-thread canvas encodes are idle tasks and Blob reads wait behind busy frames.
  it("decodes, resizes and encodes off the main thread", async () => {
    const source = await makeImage("srgb", "#ff0000", "image/png");
    const convertToBlob = vi.spyOn(OffscreenCanvas.prototype, "convertToBlob");
    const decode = vi.spyOn(window, "createImageBitmap");
    try {
      const [result, thumbnail] = await Promise.all([
        prepareImageForAttachment(source, 20 * 1024 * 1024),
        createComposerImageThumbnail(source),
      ]);
      if (!result.ok) throw new Error(result.reason);
      expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
      expect(thumbnail).toMatch(/^data:image\/png;base64,/);
      expect(convertToBlob).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
    } finally {
      convertToBlob.mockRestore();
      decode.mockRestore();
    }
  });
});

describe("startImageResize", () => {
  it("gives the worker one task for an attached photo's tile thumbnail and its resize", async () => {
    const source = await makeImage("srgb", "#ff0000", "image/jpeg");
    const postMessage = vi.spyOn(Worker.prototype, "postMessage");
    try {
      startImageResize(source);
      const [result, thumbnail] = await Promise.all([
        prepareImageForAttachment(source, 20 * 1024 * 1024),
        createComposerImageThumbnail(source),
      ]);
      if (!result.ok) throw new Error(result.reason);
      expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
      expect(thumbnail).toMatch(/^data:image\/png;base64,/);
      expect(postMessage.mock.calls.map(([message]) => message.task.kind)).toEqual(["fit"]);
    } finally {
      postMessage.mockRestore();
    }
  });
});

describe("prepareImageForAttachment decoding", () => {
  it("rejects a truncated PNG whose header still reads", async () => {
    const canvas = new OffscreenCanvas(800, 600);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d context");
    for (let x = 0; x < 800; x += 10) {
      context.fillStyle = `hsl(${x % 360} 80% 50%)`;
      context.fillRect(x, 0, 10, 600);
    }
    const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
    const whole = new File([bytes], "shot.png", { type: "image/png" });
    const truncated = new File([bytes.slice(0, Math.floor(bytes.length / 2))], "shot.png", {
      type: "image/png",
    });

    expect(await prepareImageForAttachment(whole, 10 * 1024 * 1024)).toMatchObject({ ok: true });
    expect(await prepareImageForAttachment(truncated, 10 * 1024 * 1024)).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });
});

describe("prepareImageForAttachment color", () => {
  // P3 green lies outside sRGB, so an sRGB canvas clips it; a P3 canvas would turn sRGB red's
  // stored (255,0,0) into P3 values.
  it.each([
    ["Display P3 PNG", "display-p3", "color(display-p3 0 1 0)", "image/png"],
    ["sRGB PNG", "srgb", "#ff0000", "image/png"],
  ] as const)("keeps a downscaled %s in its own color space", async (_, space, fill, type) => {
    const source = await makeImage(space, fill, type);

    const result = await prepareImageForAttachment(source, 20 * 1024 * 1024);
    if (!result.ok) throw new Error(result.reason);
    expect(result.recompressed).toBe(true);
    expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
    await expectSameColors(result.file, source);
  });
});
