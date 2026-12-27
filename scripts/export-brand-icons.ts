#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PIPELINE_ICON_COLORS,
  PIPELINE_ICON_NODES,
  PIPELINE_ICON_PATH,
} from "@t3tools/shared/pipelineBrand";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import sharp from "sharp";

import { BRAND_ASSET_PATHS, resolveWebIconOverrides } from "./lib/brand-assets.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const variants = {
  development: {
    composer: BRAND_ASSET_PATHS.developmentIconComposerProject,
    ios: BRAND_ASSET_PATHS.developmentIosIconPng,
    mac: BRAND_ASSET_PATHS.developmentDesktopIconPng,
    universal: BRAND_ASSET_PATHS.developmentUniversalIconPng,
    windows: BRAND_ASSET_PATHS.developmentWindowsIconIco,
  },
  nightly: {
    composer: BRAND_ASSET_PATHS.nightlyIconComposerProject,
    ios: BRAND_ASSET_PATHS.nightlyIosIconPng,
    mac: BRAND_ASSET_PATHS.nightlyMacIconPng,
    universal: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
    windows: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
  },
  production: {
    composer: BRAND_ASSET_PATHS.productionIconComposerProject,
    ios: BRAND_ASSET_PATHS.productionIosIconPng,
    mac: BRAND_ASSET_PATHS.productionMacIconPng,
    universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windows: BRAND_ASSET_PATHS.productionWindowsIconIco,
  },
} as const;

class IconRenderError extends Schema.TaggedError<IconRenderError>()("IconRenderError", {
  size: Schema.Number,
  cause: Schema.Defect(),
}) {}

class StaleIconAssets extends Schema.TaggedError<StaleIconAssets>()("StaleIconAssets", {
  paths: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Run vp run icons:export to regenerate: ${this.paths.join(", ")}`;
  }
}

type Colors = { readonly background: string; readonly foreground: string };

function iconSvg(colors: Colors, size: number, tile: "square" | "rounded" | "none") {
  const { foreground, background } = colors;
  const rect =
    tile === "none"
      ? ""
      : `<rect width="64" height="64" rx="${tile === "rounded" ? 14 : 0}" fill="${background}"/>`;
  const nodes = PIPELINE_ICON_NODES.map(
    ([x, y]) => `<circle cx="${x}" cy="${y}" r="5.5" fill="${foreground}"/>`,
  ).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">${rect}<path d="${PIPELINE_ICON_PATH}" fill="none" stroke="${foreground}" stroke-width="4"/>${nodes}</svg>\n`;
}

const renderPng = Effect.fn("exportBrandIcons.renderPng")(function* (
  colors: Colors,
  size: number,
  tile: Parameters<typeof iconSvg>[2],
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const png = await sharp(Buffer.from(iconSvg(colors, size, tile)))
        .png()
        .toBuffer();
      const dimensions = readPngDimensions(png);
      if (dimensions.width !== size || dimensions.height !== size) {
        throw new Error("Unexpected PNG dimensions.");
      }
      return png;
    },
    catch: (cause) => new IconRenderError({ size, cause }),
  });
});

function composerAssets(directory: string, colors: Colors) {
  const rgb = colors.background.slice(1).match(/../g) ?? [];
  const fill = `display-p3:${rgb.map((hex) => (Number.parseInt(hex, 16) / 255).toFixed(5)).join(",")},1.00000`;
  return {
    [`${directory}/Assets/text.svg`]: Buffer.from(iconSvg(colors, 128, "none")),
    [`${directory}/icon.json`]: Buffer.from(`{
  "fill": {
    "solid": "${fill}"
  },
  "groups": [
    {
      "layers": [
        {
          "image-name": "text.svg",
          "name": "Pipeline",
          "position": {
            "scale": 8,
            "translation-in-points": [0, 0]
          }
        }
      ]
    }
  ],
  "supported-platforms": {
    "circles": ["watchOS"],
    "squares": "shared"
  }
}
`),
  };
}

const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (
  check: boolean,
  androidOnly: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const generated = new Map<string, Buffer>();
  const production = PIPELINE_ICON_COLORS.production;
  const android = "apps/mobile/assets";
  const launcher = yield* renderPng(production, 432, "none");
  const white = { ...production, foreground: "#fff" };
  generated.set(`${android}/android-icon-foreground.png`, launcher);
  generated.set(`${android}/android-icon-mark.png`, yield* renderPng(white, 432, "none"));
  generated.set(`${android}/android-notification-icon.png`, yield* renderPng(white, 96, "none"));
  for (const [suffix, colors] of [
    ["dev", PIPELINE_ICON_COLORS.development],
    ["nightly", PIPELINE_ICON_COLORS.nightly],
  ] as const) {
    generated.set(
      `${android}/android-icon-background-${suffix}.png`,
      yield* renderPng({ ...colors, foreground: colors.background }, 432, "square"),
    );
  }
  generated.set(
    "apps/mobile-nitro/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png",
    launcher,
  );

  for (const brand of androidOnly ? [] : (["development", "nightly", "production"] as const)) {
    const colors = PIPELINE_ICON_COLORS[brand];
    const variant = variants[brand];
    const square = yield* renderPng(colors, 1024, "square");
    const rounded = yield* renderPng(colors, 1024, "rounded");
    const renditions = yield* Effect.forEach(
      WINDOWS_ICON_SIZES,
      (size) =>
        renderPng(colors, size, "rounded").pipe(Effect.map((contents) => ({ size, contents }))),
      { concurrency: 2 },
    );
    generated.set(variant.ios, square);
    generated.set(variant.mac, rounded);
    generated.set(variant.universal, rounded);
    generated.set(variant.windows, encodePngIco(renditions));
    const webIcons = [
      encodePngIco(renditions.filter(({ size }) => size <= 48)),
      yield* renderPng(colors, 16, "rounded"),
      yield* renderPng(colors, 32, "rounded"),
      yield* renderPng(colors, 180, "square"),
      yield* renderPng(colors, 192, "rounded"),
      yield* renderPng(colors, 512, "rounded"),
    ];
    for (const [index, override] of resolveWebIconOverrides(brand, "apps/web/public").entries()) {
      const contents = webIcons[index]!;
      generated.set(override.sourceRelativePath, contents);
      if (brand === "development") generated.set(override.targetRelativePath, contents);
    }
    for (const [file, bytes] of Object.entries(composerAssets(variant.composer, colors))) {
      generated.set(file, bytes);
    }
  }
  if (!androidOnly) {
    generated.set("assets/prod/logo.svg", Buffer.from(iconSvg(production, 64, "rounded")));
    for (const [file, bytes] of Object.entries(
      composerAssets("apps/mobile-nitro/ios/ReactNitro/AppIcon.icon", production),
    )) {
      generated.set(file, bytes);
    }
  }

  const stale: string[] = [];
  for (const [file, bytes] of generated) {
    const destination = path.join(root, file);
    if (check) {
      const current = yield* fs.readFile(destination).pipe(Effect.option);
      if (current._tag === "None" || !bytes.equals(current.value)) stale.push(file);
    } else {
      const temporary = yield* fs.makeTempFileScoped({ directory: path.dirname(destination) });
      yield* fs.writeFile(temporary, bytes);
      yield* fs.rename(temporary, destination);
    }
  }
  if (stale.length > 0) return yield* new StaleIconAssets({ paths: stale });
  yield* Console.log(`${generated.size} Pipeline icon assets ${check ? "verified" : "generated"}.`);
});

const command = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(Flag.withDefault(false)),
    androidOnly: Flag.Boolean("android-only").pipe(Flag.withDefault(false)),
  },
  ({ check, androidOnly }) => exportBrandIcons(check, androidOnly).pipe(Effect.scoped),
).pipe(Command.withDescription("Export Pipeline icons for desktop, web, and mobile."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
