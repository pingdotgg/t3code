import { describe, expect, it } from "vite-plus/test";
import {
  MAX_WALLPAPER_DIMENSION,
  MAX_WALLPAPER_FILE_BYTES,
  computeWallpaperTargetSize,
  validateWallpaperFile,
} from "./chatWallpaperStore";

describe("validateWallpaperFile", () => {
  it.each(["image/png", "image/jpeg", "image/webp", "image/avif", "image/gif", "IMAGE/PNG"])(
    "accepts supported raster MIME type %s",
    (type) => {
      expect(validateWallpaperFile({ type, size: 1024 })).toBeNull();
    },
  );

  it.each(["image/svg+xml", "text/html", "application/pdf", ""])(
    "rejects unsupported or unsafe MIME type %s",
    (type) => {
      expect(validateWallpaperFile({ type, size: 1024 })).toBe("unsupported-type");
    },
  );

  it("rejects empty files and oversized files", () => {
    expect(validateWallpaperFile({ type: "image/png", size: 0 })).toBe("decode-failed");
    expect(validateWallpaperFile({ type: "image/png", size: -10 })).toBe("decode-failed");
    expect(validateWallpaperFile({ type: "image/png", size: MAX_WALLPAPER_FILE_BYTES + 1 })).toBe(
      "file-too-large",
    );
    expect(validateWallpaperFile({ type: "image/png", size: MAX_WALLPAPER_FILE_BYTES })).toBeNull();
  });
});

describe("computeWallpaperTargetSize", () => {
  it("preserves images already within the maximum dimension", () => {
    expect(computeWallpaperTargetSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(computeWallpaperTargetSize(MAX_WALLPAPER_DIMENSION, 1440)).toEqual({
      width: MAX_WALLPAPER_DIMENSION,
      height: 1440,
    });
  });

  it("downscales landscape and portrait photos proportionally", () => {
    expect(computeWallpaperTargetSize(5120, 2880)).toEqual({ width: 2560, height: 1440 });
    expect(computeWallpaperTargetSize(2160, 3840)).toEqual({ width: 1440, height: 2560 });
  });

  it("clamps invalid dimensions safely", () => {
    expect(computeWallpaperTargetSize(0, 100)).toEqual({ width: 1, height: 1 });
    expect(computeWallpaperTargetSize(Number.NaN, 500)).toEqual({ width: 1, height: 1 });
  });
});
