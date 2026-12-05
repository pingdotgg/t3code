#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

import { BRAND_MASTER_PATHS } from "./lib/brand-assets.ts";

const ADAPTIVE_CANVAS = 432;
const SPLASH_CANVAS = 1152;
const OUTPUT_DIRECTORY = "apps/mobile/assets";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { size: Schema.Int, cause: Schema.Defect() },
) {}

const rasterize = (size: number, inner: string) =>
  Effect.tryPromise({
    try: () =>
      sharp(
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${inner}</svg>`,
        ),
      )
        .png()
        .toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ size, cause }),
  });

export const renderAndroidIcons = Effect.fn("androidIcons.render")(function* (
  mark: string,
  mono: string,
) {
  const tile = mark.match(/<rect[^>]+fill="([^"]+)"\s*\/>/)?.[1];
  if (!tile) return yield* new AndroidIconRenderError({ size: 1024, cause: "Missing mark tile" });

  const background = `<rect width="100%" height="100%" fill="${tile}"/>`;
  const foreground = mark
    .trim()
    .replace("<svg ", '<svg x="20%" y="20%" width="60%" height="60%" ')
    .replace(/<rect[^>]+\/>/, "");
  const whiteMark = mono.trim().replace("currentColor", "#fff");
  const themedMark = whiteMark.replace("<svg ", '<svg x="25%" y="25%" width="50%" height="50%" ');

  // The launcher masks a central 72dp circle in 108dp. The splash applies the same ratio.
  const adaptive = yield* rasterize(ADAPTIVE_CANVAS, foreground);
  const monochrome = yield* rasterize(ADAPTIVE_CANVAS, themedMark);
  const tilePng = yield* rasterize(ADAPTIVE_CANVAS, background);
  const splash = yield* rasterize(SPLASH_CANVAS, background + foreground);
  const notification = yield* rasterize(96, whiteMark);

  const outputs = [
    ["android-icon-foreground.png", adaptive],
    ["android-icon-mark.png", monochrome],
    ["android-icon-background-dev.png", tilePng],
    ["android-icon-background-nightly.png", tilePng],
    ["android-splash-icon-dev.png", splash],
    ["android-splash-icon-nightly.png", splash],
    ["android-splash-icon-prod.png", splash],
    ["android-notification-icon.png", notification],
  ] as const;
  return new Map(outputs.map(([name, contents]) => [`${OUTPUT_DIRECTORY}/${name}`, contents]));
});

export const exportAndroidIcons = Effect.fn("androidIcons.export")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const mark = yield* fs.readFileString(path.join(repositoryRoot, BRAND_MASTER_PATHS.mark));
  const mono = yield* fs.readFileString(path.join(repositoryRoot, BRAND_MASTER_PATHS.mono));
  const outputs = yield* renderAndroidIcons(mark, mono);
  for (const [name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, name), contents);
    yield* Console.log(`wrote ${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
