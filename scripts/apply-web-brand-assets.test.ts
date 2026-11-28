import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { applyWebBrandAssets } from "./apply-web-brand-assets.ts";
import { WEB_FAVICON_ICON_SIZES } from "./lib/icon-export.ts";

const WEB_ICON_FILENAMES = [
  "apple-touch-icon.png",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "favicon.ico",
  "icon-192x192.png",
  "icon-512x512.png",
];

it.layer(NodeServices.layer)("apply-web-brand-assets", (it) => {
  it.effect("copies the icons into an absolute target directory as given", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const targetDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "apply-web-brand-assets-",
      });

      yield* applyWebBrandAssets("production", targetDirectory);

      assert.deepStrictEqual(
        (yield* fs.readDirectory(targetDirectory)).toSorted(),
        WEB_ICON_FILENAMES,
      );
    }),
  );

  it.effect("resolves an empty target directory to the repo root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const destinations = WEB_ICON_FILENAMES.map((filename) => path.join(repoRoot, filename));
      // readDirectory does not follow symlinks, so a dangling link counts as an existing entry.
      // Names are lowercased so a case-insensitive filesystem cannot hide a differently cased file.
      const existingEntries = new Set(
        (yield* fs.readDirectory(repoRoot)).map((entry) => entry.toLowerCase()),
      );
      for (const destination of destinations) {
        assert.isFalse(
          existingEntries.has(path.basename(destination)),
          `${destination} already exists`,
        );
      }
      yield* Effect.addFinalizer(() =>
        Effect.forEach(destinations, (destination) => fs.remove(destination, { force: true })).pipe(
          Effect.orDie,
        ),
      );

      yield* applyWebBrandAssets("production", "");

      for (const destination of destinations) {
        assert.isTrue(yield* fs.exists(destination));
      }
    }),
  );

  it.effect("ships favicons with only tab-sized frames", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const brand of ["development", "nightly", "production"] as const) {
        const targetDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "apply-web-brand-assets-",
        });
        yield* applyWebBrandAssets(brand, targetDirectory);
        const ico = Buffer.from(yield* fs.readFile(path.join(targetDirectory, "favicon.ico")));
        const frameSizes = Array.from({ length: ico.readUInt16LE(4) }, (_, index) =>
          ico.readUInt8(6 + index * 16),
        );
        assert.deepStrictEqual(frameSizes, [...WEB_FAVICON_ICON_SIZES], brand);
      }
    }),
  );

  it.effect("ships web icons at 8 bits, with the large ones as palette PNGs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const brand of ["development", "nightly", "production"] as const) {
        const targetDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "apply-web-brand-assets-",
        });
        yield* applyWebBrandAssets(brand, targetDirectory);
        for (const filename of WEB_ICON_FILENAMES) {
          const contents = Buffer.from(yield* fs.readFile(path.join(targetDirectory, filename)));
          const pngs = filename.endsWith(".ico")
            ? Array.from({ length: contents.readUInt16LE(4) }, (_, index) =>
                contents.subarray(contents.readUInt32LE(6 + index * 16 + 12)),
              )
            : [contents];
          // IHDR bit depth and color type sit after the signature, chunk header, width and height.
          for (const png of pngs) {
            assert.strictEqual(png.readUInt8(24), 8, `${brand} ${filename} bit depth`);
            // Palette chunks outweigh a 16px frame, so only the large icons must be indexed.
            if (png.readUInt32BE(16) >= 180) {
              assert.strictEqual(png.readUInt8(25), 3, `${brand} ${filename} color type`);
            }
          }
        }
      }
    }),
  );
});
