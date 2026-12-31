import * as NodeModule from "node:module";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const clientAssets = "apps/server/dist/client/assets";
// Fonts and Office engines; the name check also keeps glob characters out of asarUnpack.
const officeAsset = /^[\w.-]+\.(?:zst|wasm)$/;

class OfficePackageResolutionError extends Schema.TaggedError<OfficePackageResolutionError>()(
  "OfficePackageResolutionError",
  { cause: Schema.Defect() },
) {}

export const macOfficeUnpackPatterns = Effect.fn("macOfficeUnpackPatterns")(function* (
  repoRoot: string,
  stageAppDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const packageRoots = yield* Effect.try({
    try: () => {
      const web = NodeModule.createRequire(path.join(repoRoot, "apps/web/package.json"));
      const fonts = web.resolve("@betteroffice/fonts/package.json");
      return [
        fonts,
        NodeModule.createRequire(fonts).resolve("@betteroffice/fonts-latin/package.json"),
        web.resolve("@betteroffice/fonts-cjk/package.json"),
        // These packages do not export package.json; their engines sit beside the entry point.
        ...["docx", "pptx", "xlsx"].map((name) => web.resolve(`@betteroffice/${name}`)),
      ].map((file) => path.dirname(file));
    },
    catch: (cause) => new OfficePackageResolutionError({ cause }),
  });
  const sources = new Set<string>();
  for (const root of packageRoots) {
    for (const name of yield* fs.readDirectory(root, { recursive: true })) {
      if (officeAsset.test(path.basename(name))) {
        sources.add(
          yield* digest.digestHex(Digest.sha256, yield* fs.readFile(path.join(root, name))),
        );
      }
    }
  }
  const assets = path.join(stageAppDir, clientAssets);
  const patterns: string[] = [];
  // The main Vite manifest omits worker assets. Match the shipped bytes to the installed packages.
  for (const entry of yield* fs.readDirectoryEntries(assets)) {
    if (entry.type !== "File" || !officeAsset.test(entry.name)) continue;
    const bytes = yield* fs.readFile(path.join(assets, entry.name));
    if (sources.has(yield* digest.digestHex(Digest.sha256, bytes)))
      patterns.push(`${clientAssets}/${entry.name}`);
  }
  return patterns.sort();
}, Effect.provide(Digest.layerWebCrypto));
