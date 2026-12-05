import * as NodeZlib from "node:zlib";

/** A minimal `.blend` with a 2×2 thumbnail whose bottom row Blender stores first. */
export function blendFixture(
  options: { readonly format?: "v1" | "legacy-be32"; readonly thumbnail?: boolean } = {},
): Uint8Array {
  const legacy = options.format === "legacy-be32";
  const block = (code: string, data: Buffer) => {
    const head = Buffer.alloc(legacy ? 20 : 32);
    head.write(code, 0, "latin1");
    if (legacy) head.writeInt32BE(data.length, 4);
    else head.writeBigUInt64LE(BigInt(data.length), 16);
    return Buffer.concat([head, data]);
  };
  const thumbnail = Buffer.alloc(8 + 2 * 2 * 4);
  const writeInt = (value: number, at: number) =>
    legacy ? thumbnail.writeInt32BE(value, at) : thumbnail.writeInt32LE(value, at);
  writeInt(2, 0);
  writeInt(2, 4);
  // Bottom row red, top row blue.
  for (const [pixel, rgba] of [
    [0, [255, 0, 0, 255]],
    [1, [255, 0, 0, 255]],
    [2, [0, 0, 255, 255]],
    [3, [0, 0, 255, 255]],
  ] as const) {
    thumbnail.set(rgba, 8 + pixel * 4);
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(legacy ? "BLENDER_V402" : "BLENDER17-01v0502", "latin1"),
      block("REND", Buffer.alloc(8)),
      ...(options.thumbnail === false ? [] : [block("TEST", thumbnail)]),
      block("GLOB", Buffer.alloc(16)),
      block("ENDB", Buffer.alloc(0)),
    ]),
  );
}

export const zstd = (bytes: Uint8Array) => new Uint8Array(NodeZlib.zstdCompressSync(bytes));
