import * as NodeModule from "node:module";

import { expect, it } from "@effect/vitest";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";

import { previewPng } from "./previewPng.ts";

const { PNG } = NodeModule.createRequire(import.meta.url)("playwright-core/lib/utilsBundle");

it.live("shrinks a PNG to a WebP as wide as a phone, and keeps animated or unreadable PNGs", () =>
  Effect.gen(function* () {
    const bytes: Uint8Array = PNG.sync.write(new PNG({ width: 2160, height: 200 }));
    const preview = yield* previewPng({ kind: "bytes", bytes, mimeType: "image/png" });
    if (preview.kind !== "bytes") throw new Error("Expected bytes.");
    expect(preview.mimeType).toBe("image/webp");
    expect(readImageDimensions(preview.bytes)).toEqual({ width: 1080, height: 100 });

    const animation = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAGQD6AAAs35jzQAAAA1JREFUeJxj+M/A8B8ABQAB/4mZPR0AAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAGQD6AAAKA2JGQAAABFmZEFUAAAAAnicY2Bg+P8fAAMCAf/1e6XXAAAAAElFTkSuQmCC",
      "base64",
    );
    const animated = { kind: "bytes", bytes: animation, mimeType: "image/png" } as const;
    expect(yield* previewPng(animated)).toBe(animated);

    const broken = { kind: "bytes", bytes: bytes.subarray(0, 40), mimeType: "image/png" } as const;
    expect(yield* previewPng(broken)).toBe(broken);
  }),
);
