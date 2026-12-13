import { sha256 } from "@noble/hashes/sha2";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";

import { importOpenVsxThemeExtension, type OpenVsxThemeExtension } from "./openVsxThemes";
import { themeColorToHex } from "./themePalette";

const ASSET_ROOT = "https://open-vsx.org/api/demo/theme/1.0.0/file";
const EXTENSION: OpenVsxThemeExtension = {
  collectionId: "open-vsx:demo.theme",
  id: "demo.theme",
  name: "Demo Theme",
  publisher: "demo",
  description: "",
  downloadCount: 1,
  iconUrl: null,
  sourceUrl: null,
  license: "MIT",
  manifestUrl: `${ASSET_ROOT}/package.json`,
  sha256Url: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
  version: "1.0.0",
  vsixUrl: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
};

async function serveExtension(
  files: Record<string, string>,
  themes = [{ label: "Demo", uiTheme: "vs-dark", path: "./themes/demo.json" }],
) {
  const manifest = {
    publisher: "demo",
    name: "theme",
    version: "1.0.0",
    license: "MIT",
    contributes: { themes },
  };
  const zip = new JSZip().file("extension/package.json", JSON.stringify(manifest));
  for (const [path, contents] of Object.entries(files)) zip.file(`extension/${path}`, contents);
  const packageBytes = await zip.generateAsync({ type: "arraybuffer" });
  const checksum = [...sha256(new Uint8Array(packageBytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === EXTENSION.manifestUrl) return new Response(JSON.stringify(manifest));
      if (url === EXTENSION.sha256Url) return new Response(checksum);
      return new Response(packageBytes);
    }),
  );
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

const tmTheme = (rules: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>name</key><string>Demo</string>
  <key>settings</key><array>${rules}</array>
</dict></plist>`;

const defaults = (foreground?: string, background?: string) =>
  `<dict><key>settings</key><dict>${foreground ? `<key>foreground</key><string>${foreground}</string>` : ""}${background ? `<key>background</key><string>${background}</string>` : ""}</dict></dict>`;

const rule = (scope: string, foreground: string) =>
  `<dict><key>scope</key><string>${scope}</string><key>settings</key><dict><key>foreground</key><string>${foreground}</string></dict></dict>`;

describe("Open VSX themes", () => {
  it("imports a contributed TextMate theme", async () => {
    using _openVsx = await serveExtension(
      {
        "themes/demo.tmTheme": tmTheme(
          defaults(undefined, "#202030") + defaults("#ddeeff") + rule("keyword", "#ff22cc"),
        ),
      },
      [{ label: "Demo", uiTheme: "vs-dark", path: "./themes/demo.tmTheme" }],
    );

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(themeColorToHex(theme!.colors.canvas)).toBe("#202030");
    expect(themeColorToHex(theme!.colors.text)).toBe("#ddeeff");
    expect(theme?.syntax?.dark).toMatchObject({
      foreground: { color: "#ddeeff" },
      keyword: { color: "#ff22cc" },
    });
  });

  it.each([
    { background: "#202030", canvas: "#202030" },
    { background: undefined, canvas: "#151521" },
  ])(
    "imports packaged TextMate token colors with canvas $canvas",
    async ({ background, canvas }) => {
      using _openVsx = await serveExtension({
        "themes/demo.json": JSON.stringify({
          colors: { "editor.background": "#151521" },
          tokenColors: "./syntax/demo.tmTheme",
        }),
        "themes/syntax/demo.tmTheme": tmTheme(
          defaults("#ddeeff", background) + rule("keyword", "#ff22cc") + rule("string", "#22ccff"),
        ),
      });

      const [theme] = await importOpenVsxThemeExtension(EXTENSION);

      expect(themeColorToHex(theme!.colors.canvas)).toBe(canvas);
      expect(theme?.syntax?.dark).toMatchObject({
        foreground: { color: "#ddeeff" },
        keyword: { color: "#ff22cc" },
        string: { color: "#22ccff" },
      });
    },
  );
});
