import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PluginManifest } from "./plugins.ts";

const decode = Schema.decodeUnknownSync(PluginManifest, { onExcessProperty: "error" });
describe("plugin preferences", () => {
  it("rejects CSS and out-of-range shell geometry", () => {
    const manifest = { apiVersion: 1, id: "test", name: "Test", version: "1.0.0" };
    expect(() =>
      decode({
        ...manifest,
        contributes: { replyFonts: [{ name: "Unsafe", family: "serif; color: red" }] },
      }),
    ).toThrow();
    expect(() =>
      decode({
        ...manifest,
        contributes: {
          shellStyle: { inset: 512, radius: 8, lightMaterial: "#ffffff", darkMaterial: "#000000" },
        },
      }),
    ).toThrow();
  });
});
