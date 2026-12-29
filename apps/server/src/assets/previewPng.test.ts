import * as NodeModule from "node:module";

import { expect, it } from "@effect/vitest";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";

import { previewPng } from "./previewPng.ts";

const { PNG } = NodeModule.createRequire(import.meta.url)("playwright-core/lib/utilsBundle");

it.live("shrinks a PNG to a WebP as wide as a phone, and keeps one it cannot read", () =>
  Effect.gen(function* () {
    const bytes: Uint8Array = PNG.sync.write(new PNG({ width: 2160, height: 200 }));
    const preview = yield* previewPng({ kind: "bytes", bytes, mimeType: "image/png" });
    if (preview.kind !== "bytes") throw new Error("Expected bytes.");
    expect(preview.mimeType).toBe("image/webp");
    expect(readImageDimensions(preview.bytes)).toEqual({ width: 1080, height: 100 });

    const broken = { kind: "bytes", bytes: bytes.subarray(0, 40), mimeType: "image/png" } as const;
    expect(yield* previewPng(broken)).toBe(broken);
  }),
);
