#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import { renderAndroidIcons } from "./export-android-icons.ts";
import {
  BRAND_ASSET_PATHS,
  BRAND_MASTER_PATHS,
  DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
  resolveWebIconOverrides,
} from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

export class IconExportRenderError extends Schema.TaggedError<IconExportRenderError>()(
  "IconExportRenderError",
  { width: Schema.Int, height: Schema.Int, cause: Schema.Defect() },
) {}

export class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Generated icon assets are stale:\n${this.paths.map((path) => `- ${path}`).join("\n")}`;
  }
}

const ICON_VARIANTS = [
  {
    project: BRAND_ASSET_PATHS.developmentIconComposerProject,
    pngs: [
      BRAND_ASSET_PATHS.developmentIosIconPng,
      BRAND_ASSET_PATHS.developmentDesktopIconPng,
      BRAND_ASSET_PATHS.developmentUniversalIconPng,
    ],
    ico: BRAND_ASSET_PATHS.developmentWindowsIconIco,
  },
  {
    project: BRAND_ASSET_PATHS.nightlyIconComposerProject,
    pngs: [
      BRAND_ASSET_PATHS.nightlyIosIconPng,
      BRAND_ASSET_PATHS.nightlyMacIconPng,
      BRAND_ASSET_PATHS.nightlyLinuxIconPng,
    ],
    ico: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
  },
  {
    project: BRAND_ASSET_PATHS.productionIconComposerProject,
    pngs: [
      BRAND_ASSET_PATHS.productionIosIconPng,
      BRAND_ASSET_PATHS.productionMacIconPng,
      BRAND_ASSET_PATHS.productionLinuxIconPng,
    ],
    ico: BRAND_ASSET_PATHS.productionWindowsIconIco,
  },
] as const;

const LINUX_ICON_SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512] as const;

// Retina entries use the pixel size, so a 16pt @2x icon also uses the small master.
const ICNS_RENDITIONS = [
  ["icp4", 16],
  ["icp5", 32],
  ["ic11", 32],
  ["ic12", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic13", 256],
  ["ic09", 512],
  ["ic14", 512],
  ["ic10", 1024],
] as const;

function icnsHeader(type: string, payloadSize: number) {
  const header = Buffer.alloc(8);
  header.write(type, "ascii");
  header.writeUInt32BE(header.length + payloadSize, 4);
  return header;
}

function svgBody(svg: string) {
  return svg
    .trim()
    .replace(/^<svg[^>]*>\s*/, "")
    .replace(/\s*<\/svg>$/, "");
}

function svgViewBox(svg: string) {
  const viewBox = svg.match(/viewBox="([^"]+)"/)?.[1];
  if (!viewBox) throw new Error("Missing brand master viewBox");
  return viewBox;
}

function svgImage(svg: string, placement: string) {
  return `<svg ${placement} viewBox="${svgViewBox(svg)}">${svgBody(svg)}</svg>`;
}

function svgCanvas(width: number, height: number, body: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`;
}

const rasterize = (svg: string, width: number, height: number, format: "png" | "webp" = "png") =>
  Effect.tryPromise({
    try: () => {
      const image = sharp(
        Buffer.from(svgCanvas(width, height, svgImage(svg, 'width="100%" height="100%"'))),
      );
      return (format === "png" ? image.png() : image.webp({ lossless: true })).toBuffer();
    },
    catch: (cause) => new IconExportRenderError({ width, height, cause }),
  });

function iconComposerSettings(tile: string) {
  const channels = [1, 3, 5].map((index) =>
    (Number.parseInt(tile.slice(index, index + 2), 16) / 255).toFixed(5),
  );
  return `{
  "fill": {
    "solid": "display-p3:${channels.join(",")},1.00000"
  },
  "groups": [
    {
      "layers": [
        {
          "image-name": "text.svg",
          "name": "Mark"
        }
      ]
    }
  ],
  "supported-platforms": {
    "circles": ["watchOS"],
    "squares": "shared"
  }
}\n`;
}

function dmgBackground(wordmark: string, background: string, foreground: string, badge: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="864" viewBox="0 0 640 432">
  <rect width="640" height="432" fill="${background}"/>
  ${svgImage(wordmark, 'x="32" y="38" width="116" height="20"')}
  <g fill="${foreground}" font-family="Helvetica" text-anchor="middle">${badge}
    <text x="320" y="104" font-size="23" font-weight="700">Drag L3 Code into Applications.</text>
    <text x="320" y="367" font-size="12">Once copied, open it from Applications.</text>
  </g>
  <path d="M270 204Q320 179 370 204M358 190L370 204L351 209" stroke="${foreground}" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
</svg>\n`;
}

function renderGeometry(
  masters: { readonly mono: string; readonly wordmark: string },
  ink: string,
  paper: string,
) {
  const monoPath = masters.mono.match(/\bd="([^"]+)"/)?.[1];
  const wordmarkViewBox = svgViewBox(masters.wordmark);
  const [, , width, height] = wordmarkViewBox.split(/\s+/).map(Number);
  const [letters, cursor] = [...masters.wordmark.matchAll(/<path fill="([^"]+)" d="([^"]+)"/g)];
  if (!monoPath || !letters?.[2] || !cursor?.[1] || !cursor[2] || !width || !height) {
    throw new Error("Invalid mark or wordmark geometry");
  }
  return `${JSON.stringify(
    {
      monoViewBox: svgViewBox(masters.mono),
      monoPath,
      wordmarkViewBox,
      wordmarkWidth: width,
      wordmarkHeight: height,
      wordmarkLetters: { path: letters[2], light: ink, dark: paper },
      wordmarkCursor: { path: cursor[2], fill: cursor[1] },
    },
    null,
    2,
  )}\n`;
}

function themedSmallMark(light: string, dark: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${svgViewBox(light)}">
  <style>.dark-mark { display: none; } @media (prefers-color-scheme: dark) { .light-mark { display: none; } .dark-mark { display: inline; } }</style>
  <g class="light-mark">${svgBody(light)}</g>
  <g class="dark-mark">${svgBody(dark)}</g>
</svg>\n`;
}

const writeAtomically = Effect.fn("iconExport.writeAtomically")(function* (
  targetPath: string,
  contents: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(targetPath);
  yield* fs.makeDirectory(directory, { recursive: true });
  const temporaryPath = yield* fs.makeTempFileScoped({ directory, prefix: ".l3-icon-export-" });
  yield* fs.writeFile(temporaryPath, contents);
  yield* fs.rename(temporaryPath, targetPath);
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const masters = yield* Effect.all({
    mark: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.mark)),
    small: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.small)),
    smallLight: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.smallLight)),
    mono: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.mono)),
    wordmark: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.wordmark)),
    wordmarkDark: fs.readFileString(path.join(root, BRAND_MASTER_PATHS.wordmarkDark)),
  });
  const ink = masters.mark.match(/<rect[^>]+fill="(#[0-9a-f]{6})"/)?.[1];
  const paper = masters.wordmarkDark.match(/<path fill="([^"]+)"/)?.[1];
  if (!ink || !paper) throw new Error("Missing brand master colors");

  const generated = new Map<string, Buffer>(yield* renderAndroidIcons(masters.mark, masters.mono));
  const set = (name: string, contents: string | Buffer) =>
    generated.set(name, typeof contents === "string" ? Buffer.from(contents) : contents);

  const renditions = new Map<number, Buffer>();
  for (const size of new Set([
    ...WINDOWS_ICON_SIZES,
    ...LINUX_ICON_SIZES,
    ...ICNS_RENDITIONS.map(([, size]) => size),
    180,
    192,
  ])) {
    renditions.set(size, yield* rasterize(size <= 32 ? masters.small : masters.mark, size, size));
  }
  const png = (size: number) => {
    const rendition = renditions.get(size);
    if (!rendition) throw new Error(`Missing ${size}px icon rendition`);
    return rendition;
  };
  const ico = encodePngIco(WINDOWS_ICON_SIZES.map((size) => ({ size, contents: png(size) })));
  const icnsImages = ICNS_RENDITIONS.map(([type, size]) => {
    const contents = png(size);
    return Buffer.concat([icnsHeader(type, contents.length), contents]);
  });
  const icnsPayload = Buffer.concat(icnsImages);
  const icns = Buffer.concat([icnsHeader("icns", icnsPayload.length), icnsPayload]);

  for (const variant of ICON_VARIANTS) {
    for (const name of variant.pngs) set(name, png(1024));
    set(variant.ico, ico);
    set(`${variant.project}/icon.json`, iconComposerSettings(ink));
    set(
      `${variant.project}/Assets/text.svg`,
      masters.mark.replace("<svg ", '<svg width="1024" height="1024" '),
    );
  }
  for (const name of [
    BRAND_ASSET_PATHS.productionMacIconIcns,
    BRAND_ASSET_PATHS.nightlyMacIconIcns,
  ]) {
    set(name, icns);
  }
  for (const directory of [
    BRAND_ASSET_PATHS.productionLinuxIconDirectory,
    BRAND_ASSET_PATHS.nightlyLinuxIconDirectory,
  ]) {
    for (const size of LINUX_ICON_SIZES) set(`${directory}/${size}x${size}.png`, png(size));
  }

  const webIcons = new Map([
    ["favicon.ico", ico],
    ["favicon-16x16.png", png(16)],
    ["favicon-32x32.png", png(32)],
    ["apple-touch-icon.png", png(180)],
    ["icon-192x192.png", png(192)],
    ["icon-512x512.png", png(512)],
  ]);
  for (const brand of ["development", "nightly", "production"] as const) {
    for (const override of resolveWebIconOverrides(brand, "apps/web/public")) {
      const contents = webIcons.get(path.basename(override.targetRelativePath));
      if (!contents) throw new Error(`Missing web icon: ${override.sourceRelativePath}`);
      set(override.sourceRelativePath, contents);
    }
  }
  for (const override of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
    const contents = generated.get(override.sourceRelativePath);
    if (!contents) throw new Error(`Missing web icon: ${override.sourceRelativePath}`);
    set(override.targetRelativePath, contents);
  }
  const faviconSvg = themedSmallMark(masters.smallLight, masters.small);
  set("apps/web/public/favicon.svg", faviconSvg);
  set("apps/docs/public/logo.svg", faviconSvg);
  set("apps/docs/public/favicon.ico", ico);
  set("apps/docs/public/apple-touch-icon.png", png(180));
  set("apps/marketing/public/favicon.ico", ico);
  set("apps/marketing/public/favicon-16x16.png", png(16));
  set("apps/marketing/public/favicon-32x32.png", png(32));
  set("apps/marketing/public/apple-touch-icon.png", png(180));
  set("assets/prod/logo.svg", masters.mark);
  set("apps/mobile/assets/widget/L3Mark.svg", masters.mono.replace("currentColor", "#000"));
  set("assets/l3-geometry.json", renderGeometry(masters, ink, paper));

  set(
    "apps/desktop/resources/dmg/dmg-background-latest.svg",
    dmgBackground(masters.wordmark, paper, ink, ""),
  );
  set(
    "apps/desktop/resources/dmg/dmg-background-nightly.svg",
    dmgBackground(
      masters.wordmarkDark,
      ink,
      paper,
      '\n    <text x="608" y="52" font-size="9" text-anchor="end">NIGHTLY</text>',
    ),
  );

  const marketingIcon = yield* rasterize(masters.mark, 512, 512, "webp");
  set("apps/marketing/src/assets/icon.webp", marketingIcon);
  set("apps/marketing/src/assets/icon-nightly.webp", marketingIcon);
  const socialCard = svgCanvas(
    2400,
    1260,
    `<rect width="100%" height="100%" fill="${ink}"/>
      ${svgImage(masters.mark, 'x="280" y="360" width="540" height="540"')}
      ${svgImage(masters.wordmarkDark, 'x="935" y="540" width="1185" height="180"')}`,
  ).replace("<svg ", '<svg viewBox="0 0 2400 1260" ');
  set(
    "apps/marketing/src/assets/social-card.webp",
    yield* rasterize(socialCard, 2400, 1260, "webp"),
  );
  for (const width of [320, 640, 960]) {
    const height = (width * 5) / 4;
    const suffix = width === 960 ? "" : `-${width}`;
    for (const [concept, backdrop] of [
      ["lime", paper],
      ["nightly-clouds", ink],
    ]) {
      const artwork = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 400">
        <rect width="320" height="400" fill="${backdrop}"/>
        ${svgImage(masters.mark, 'x="48" y="88" width="224" height="224"')}
      </svg>`;
      set(
        `apps/marketing/public/95/l3-code-concepts/l3-code-${concept}${suffix}.webp`,
        yield* rasterize(artwork, width, height, "webp"),
      );
    }
  }

  if (checkOnly) {
    const stale = yield* Effect.filter([...generated.keys()], (name) =>
      fs.readFile(path.join(root, name)).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(new Uint8Array())),
        Effect.map((actual) => !generated.get(name)?.equals(actual)),
      ),
    );
    if (stale.length > 0) return yield* new IconExportAssetsStaleError({ paths: stale });
    yield* Console.log(`All ${generated.size} generated icon assets are current.`);
    return;
  }

  for (const [name, contents] of generated) {
    yield* writeAtomically(path.join(root, name), contents);
  }
  yield* Console.log(`Updated ${generated.size} generated icon assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  { check: Flag.Boolean("check").pipe(Flag.withDefault(false)) },
  ({ check }) => exportBrandIcons(check).pipe(Effect.scoped),
).pipe(Command.withDescription("Export app and web icons from the L3 brand masters."));

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
