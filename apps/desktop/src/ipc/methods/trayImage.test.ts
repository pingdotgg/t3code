import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { TrayImage, recolorForLightTaskbar } from "./trayImage.ts";

describe("TrayImage payload", () => {
  const decode = Schema.decodeUnknownSync(TrayImage);

  it("accepts a small PNG data URL", () => {
    expect(decode({ image: "data:image/png;base64,aGVsbG8=" })).toEqual({
      image: "data:image/png;base64,aGVsbG8=",
    });
  });

  it("accepts null, which restores the app icon", () => {
    expect(decode({ image: null })).toEqual({ image: null });
  });

  it("rejects anything that is not a small PNG data URL", () => {
    for (const image of [
      "https://example.com/icon.png",
      "data:image/jpeg;base64,aGVsbG8=",
      `data:image/png;base64,${"a".repeat(16_384)}`,
      "",
    ]) {
      expect(() => decode({ image })).toThrow();
    }
  });
});

describe("recolorForLightTaskbar", () => {
  it("turns white pixels black and keeps colour and alpha", () => {
    const out = recolorForLightTaskbar(
      Buffer.from([255, 255, 255, 255, 36, 165, 245, 255, 255, 255, 255, 77]),
    );
    expect([...out]).toEqual([0, 0, 0, 255, 36, 165, 245, 255, 0, 0, 0, 77]);
  });
});
