import { sha256 } from "@noble/hashes/sha2";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { getMessages, setLocale } from "gt-react";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  importOpenVsxThemeExtension,
  searchOpenVsxThemes,
  type OpenVsxThemeExtension,
} from "@t3tools/shared/openVsxThemes";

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
        colors: { "editor.background": "#151521", "editor.foreground": "#f8f8f2" },
        tokenColors: "./syntax/demo.tmTheme",
      }),
      "themes/syntax/demo.tmTheme": tmTheme(
        defaults("#ddeeff") + rule("keyword", "#ff22cc") + rule("string", "#22ccff"),
      ),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark).toMatchObject({
      foreground: { color: "#f8f8f2" },
      keyword: { color: "#ff22cc" },
      string: { color: "#22ccff" },
    });
  });

  it("keeps an earlier unscoped foreground when a later rule has no foreground", async () => {
    using _openVsx = await serveExtension({
      "themes/demo.json": JSON.stringify({
        colors: { "editor.background": "#151521" },
        tokenColors: "./syntax/demo.tmTheme",
      }),
      "themes/syntax/demo.tmTheme": tmTheme(
        defaults("#ddeeff") +
          rule("keyword", "#ff22cc") +
          "<dict><key>settings</key><dict><key>fontStyle</key><string>italic</string></dict></dict>",
      ),
    });

    const [theme] = await importOpenVsxThemeExtension(EXTENSION);

    expect(theme?.syntax?.dark?.foreground).toEqual({ color: "#ddeeff" });
  });
});

it("shows a failed search in the language on screen when it fails", async () => {
  await setLocale("en");
  await using _english = { [Symbol.asyncDispose]: () => setLocale("en") };
  using _fetch = vi.spyOn(window, "fetch").mockImplementation(async () => {
    await setLocale("de");
    return new Response(null, { status: 503 });
  });

  const failure = await searchOpenVsxThemes("dark").catch((cause: unknown) => cause);

  expect(thrownErrorMessage(failure, await getMessages())).toBe(
    "Die Open-VSX-Suche ist gerade nicht verfügbar.",
  );
});
