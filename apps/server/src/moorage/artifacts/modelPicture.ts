import { PNG } from "pngjs";

/** As wide as the picture `preview_snapshot` gives an agent; the height a long page may need. */
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 2000;
/** Models refuse an image over 5 MB once it is in base64. */
const MAX_BYTES = 3 * 1024 * 1024;
/** About a 5K screen. A larger PNG is not decoded, which would hold the server's thread too long. */
const MAX_DECODED_PIXELS = 15_000_000;
/** Bytes of a stored picture worth reading at all. */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

/** A PNG is shrunk; a JPEG or WebP goes as it is when it already fits; nothing else goes. */
export const isModelPictureType = (mimeType: string) =>
  mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp";

export interface ModelPicture {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

const fits = (width: number, height: number) => width <= MAX_WIDTH && height <= MAX_HEIGHT;

const pngSize = (bytes: Uint8Array) => {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.length < 24 || view.toString("latin1", 12, 16) !== "IHDR"
    ? null
    : { width: view.readUInt32BE(16), height: view.readUInt32BE(20) };
};

const jpegSize = (bytes: Uint8Array) => {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 9 < view.length && view[offset] === 0xff) {
    const marker = view[offset + 1]!;
    const length = view.readUInt16BE(offset + 2);
    // Every start-of-frame marker but DHT (c4), JPG (c8) and DAC (cc).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: view.readUInt16BE(offset + 7), height: view.readUInt16BE(offset + 5) };
    }
    offset += 2 + length;
  }
  return null;
};

const webpSize = (bytes: Uint8Array) => {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < 30 || view.toString("latin1", 8, 12) !== "WEBP") return null;
  switch (view.toString("latin1", 12, 16)) {
    case "VP8X":
      return { width: 1 + view.readUIntLE(24, 3), height: 1 + view.readUIntLE(27, 3) };
    case "VP8 ":
      return { width: view.readUInt16LE(26) & 0x3fff, height: view.readUInt16LE(28) & 0x3fff };
    case "VP8L": {
      const bits = view.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    default:
      return null;
  }
};

const decode = (bytes: Uint8Array) =>
  new Promise<PNG>((resolve, reject) =>
    new PNG().parse(Buffer.from(bytes), (error, png) => (error ? reject(error) : resolve(png))),
  );

const encode = (png: PNG) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    png
      .pack()
      .on("data", (chunk: Buffer) => chunks.push(chunk))
      .on("end", () => resolve(Buffer.concat(chunks)))
      .on("error", reject);
  });

/** Each pixel of the smaller picture is the average of the pixels it covers. */
const shrunk = (source: PNG, width: number, height: number) => {
  const target = new PNG({ width, height });
  const xScale = source.width / width;
  const yScale = source.height / height;
  for (let y = 0; y < height; y++) {
    const top = Math.floor(y * yScale);
    const bottom = Math.max(top + 1, Math.floor((y + 1) * yScale));
    for (let x = 0; x < width; x++) {
      const left = Math.floor(x * xScale);
      const right = Math.max(left + 1, Math.floor((x + 1) * xScale));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = top; sy < bottom; sy++) {
        let i = (sy * source.width + left) * 4;
        for (let sx = left; sx < right; sx++, i += 4) {
          r += source.data[i]!;
          g += source.data[i + 1]!;
          b += source.data[i + 2]!;
          a += source.data[i + 3]!;
        }
      }
      const count = (bottom - top) * (right - left);
      const o = (y * width + x) * 4;
      target.data[o] = Math.round(r / count);
      target.data[o + 1] = Math.round(g / count);
      target.data[o + 2] = Math.round(b / count);
      target.data[o + 3] = Math.round(a / count);
    }
  }
  return target;
};

/** A copy of a picture small enough to hand to a model, as `preview_snapshot` would. */
export async function modelPictureOf(picture: ModelPicture): Promise<ModelPicture | null> {
  const { mimeType, bytes } = picture;
  if (mimeType === "image/jpeg" || mimeType === "image/webp") {
    const size = mimeType === "image/jpeg" ? jpegSize(bytes) : webpSize(bytes);
    return size && fits(size.width, size.height) && bytes.byteLength <= MAX_BYTES ? picture : null;
  }
  if (mimeType !== "image/png") return null;
  const size = pngSize(bytes);
  if (size === null || size.width * size.height > MAX_DECODED_PIXELS) return null;
  if (fits(size.width, size.height) && bytes.byteLength <= MAX_BYTES) return picture;
  const scale = Math.min(1, MAX_WIDTH / size.width, MAX_HEIGHT / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  const small = await encode(shrunk(await decode(bytes), width, height));
  return small.byteLength <= MAX_BYTES ? { mimeType, bytes: small } : null;
}
