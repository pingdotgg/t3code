import { sha256 } from "@noble/hashes/sha2";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";

import { importOpenVsxThemeExtension, type OpenVsxThemeExtension } from "./openVsxThemes";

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

const defaults = (foreground: string) =>
  `<dict><key>settings</key><dict><key>foreground</key><string>${foreground}</string></dict></dict>`;

const rule = (scope: string, foreground: string) =>
  `<dict><key>scope</key><string>${scope}</string><key>settings</key><dict><key>foreground</key><string>${foreground}</string></dict></dict>`;

describe("Open VSX themes", () => {
  it("reads token colors from a packaged TextMate theme file", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "./syntax/demo.tmTheme",
      }),
      "themes/syntax/demo.tmTheme": tmTheme(
        defaults("#ddeeff") + rule("keyword", "#ff22cc") + rule("string", "#22ccff"),
      ),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark).toMatchObject({
      foreground: { color: "#ddeeff" },
      keyword: { color: "#ff22cc" },
      string: { color: "#22ccff" },
    });
  });

  it("reads a packaged TextMate theme whose file name ends in .json", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "./tokens.json",
      }),
      "themes/tokens.json": tmTheme(rule("keyword", "#ff22cc")),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark).toMatchObject({ keyword: { color: "#ff22cc" } });
  });

  it("takes code's default color from a packaged TextMate theme with no scoped rules", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "./demo.tmTheme",
      }),
      "themes/demo.tmTheme": tmTheme(defaults("#ddeeff")),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark).toEqual({ foreground: { color: "#ddeeff" } });
  });

  it("imports a theme whose token colors reference is empty", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "",
      }),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax).toBeUndefined();
  });

  it("counts a TextMate theme shared by many variants once", async () => {
    const files: Record<string, string> = {
      "themes/shared.tmTheme": tmTheme(rule("keyword", "#ff22cc")),
    };
    const themes = Array.from({ length: 36 }, (_, variant) => {
      for (let depth = 0; depth < 8; depth += 1) {
        files[`themes/v${variant}-${depth}.json`] = JSON.stringify(
          depth < 7
            ? { include: `./v${variant}-${depth + 1}.json` }
            : { colors: { "editor.background": "#151521" }, tokenColors: "./shared.tmTheme" },
        );
      }
      return { label: `Demo ${variant}`, uiTheme: "vs-dark", path: `./themes/v${variant}-0.json` };
    });
    using _openVsx = await serveExtension(files, themes);

    const imported = await importOpenVsxThemeExtension(EXTENSION);

    expect(imported).toHaveLength(36);
    expect(imported[35]?.syntax?.dark).toMatchObject({ keyword: { color: "#ff22cc" } });
  });

  it("keeps an included theme's packaged token colors beneath its own", async () => {
    using _openVsx = await serveExtension({
      "themes/base.json": JSON.stringify({ tokenColors: "./base.tmTheme" }),
      "themes/base.tmTheme": tmTheme(rule("keyword", "#ff22cc") + rule("string", "#22ccff")),
      "themes/demo.json": JSON.stringify({
        include: "./base.json",
        colors: { "editor.background": "#151521" },
        tokenColors: [{ scope: "string", settings: { foreground: "#ccff22" } }],
      }),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark).toMatchObject({
      keyword: { color: "#ff22cc" },
      string: { color: "#ccff22" },
    });
  });

  it("rejects a packaged TextMate theme that is not a property list", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "./demo.tmTheme",
      }),
      "themes/demo.tmTheme": "<plist><dict><key>settings</key>",
    });

    await expect(importOpenVsxThemeExtension(EXTENSION)).rejects.toThrow(
      "could not be imported safely",
    );
  });
});
