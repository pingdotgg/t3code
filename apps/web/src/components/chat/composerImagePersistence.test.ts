import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type ComposerImageAttachment, hydrateImagesFromPersisted } from "../../composerDraftStore";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import { serializeComposerImages } from "./composerImagePersistence";

vi.mock("../../lib/imageCompression", () => ({ readFileAsDataUrl: vi.fn() }));

function image(id: string): ComposerImageAttachment {
  const file = new File([id], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

describe("serializeComposerImages", () => {
  beforeEach(() => {
    vi.mocked(readFileAsDataUrl).mockReset();
  });

  it("reads only new images and drops removed images without rereading retained bytes", async () => {
    const a = image("a");
    const b = image("b");
    vi.mocked(readFileAsDataUrl).mockImplementation(async (file) =>
      file === a.file ? "data:image/png;base64,YQ==" : "data:image/png;base64,Yg==",
    );

    const first = await serializeComposerImages([a], []);
    expect(first).toEqual([
      {
        id: "a",
        name: "a.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,YQ==",
      },
    ]);
    expect(readFileAsDataUrl).toHaveBeenCalledTimes(1);

    const second = await serializeComposerImages([a, b], first);
    expect(second).toEqual([
      first[0],
      {
        id: "b",
        name: "b.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,Yg==",
      },
    ]);
    expect(readFileAsDataUrl).toHaveBeenCalledTimes(2);
    expect(readFileAsDataUrl).toHaveBeenNthCalledWith(2, b.file);

    expect(await serializeComposerImages([a], second)).toEqual(first);
    const smaller = {
      id: "a",
      name: "a.png",
      mimeType: "image/webp",
      sizeBytes: 4,
      dataUrl: "data:image/webp;base64,UklGRg==",
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-09-01T00:00:00.000Z",
        appName: "Editor",
        windowTitle: "main.ts",
        accessibility: {
          format: "element-tree" as const,
          coordinateSpace: "captured-image" as const,
          imageSize: { width: 1000, height: 750 },
          truncated: false,
          root: { role: "window", bounds: null, children: [] },
        },
      },
    };
    const [resaved] = await serializeComposerImages([a], [smaller]);
    expect(resaved).toEqual(smaller);
    const [restored] = hydrateImagesFromPersisted([resaved!]);
    expect(restored).toMatchObject({
      mimeType: "image/webp",
      sizeBytes: 4,
      source: smaller.source,
    });
    expect(restored?.file).toMatchObject({ size: 4, type: "image/webp" });
    expect(await serializeComposerImages([], second)).toEqual([]);
    expect(readFileAsDataUrl).toHaveBeenCalledTimes(2);
  });
});
