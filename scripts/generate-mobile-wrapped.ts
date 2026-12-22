#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { build } from "esbuild";

import gtConfig from "../apps/web/gt.config.json" with { type: "json" };

class MobileWrappedBuildError extends Schema.TaggedError<MobileWrappedBuildError>()(
  "MobileWrappedBuildError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const Catalog = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(Catalog);
const encodeCatalog = Schema.encodeEffect(Catalog);
const encodeString = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** The catalog keys of the story's own strings, so the bundle ships those and not the whole app's. */
const storyCatalogKeys = Effect.fn("storyCatalogKeys")(function* (webDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-wrapped-" });
  const config = path.join(dir, "gt.config.json");
  yield* fs.writeFileString(
    config,
    yield* encodeCatalog({
      ...gtConfig,
      src: ["src/components/wrapped/**/*.{ts,tsx}"],
      files: { gt: { output: path.join(dir, "[locale].json") } },
    }),
  );
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate", "--config", config],
      { cwd: webDir, stdout: "ignore", stderr: "inherit" },
    ),
  );
  if (exitCode !== 0) {
    return yield* new MobileWrappedBuildError({ message: "Could not extract the story's strings" });
  }
  return Object.keys(
    yield* fs.readFileString(path.join(dir, "en.json")).pipe(Effect.flatMap(decodeCatalog)),
  );
});

const generateMobileWrapped = Effect.fn("generateMobileWrapped")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDir = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const entryPoint = path.join(rootDir, "apps/web/src/components/wrapped/mobileWrappedEntry.tsx");
  const outputFile = path.join(
    rootDir,
    "apps/mobile/src/features/wrapped/wrappedWebBundle.generated.json",
  );

  const result = yield* Effect.tryPromise({
    try: () =>
      build({
        entryPoints: [entryPoint],
        bundle: true,
        write: false,
        format: "iife",
        target: "es2022",
        jsx: "automatic",
        minify: true,
        define: {
          "process.env.NODE_ENV": '"production"',
        },
        alias: {
          "~": path.join(rootDir, "apps/web/src"),
          "@t3tools/shared/wrappedStoryModel": path.join(
            rootDir,
            "apps/web/src/components/wrapped/mobileWrappedStoryShim.ts",
          ),
        },
        nodePaths: [
          path.join(rootDir, "apps/web/node_modules"),
          path.join(rootDir, "node_modules"),
        ],
      }),
    catch: (cause) =>
      new MobileWrappedBuildError({ message: "Failed to bundle mobile wrapped web bundle", cause }),
  });

  const js = result.outputFiles[0]?.text ?? "";
  if (!js) {
    return yield* new MobileWrappedBuildError({
      message: "Empty output from mobile wrapped web bundle",
    });
  }

  const keys = yield* storyCatalogKeys(path.join(rootDir, "apps/web"));
  const catalogs = path.join(rootDir, "apps/web/src/i18n/translations");
  const translations: string[] = [];
  for (const locale of gtConfig.locales) {
    const catalog = yield* fs
      .readFileString(path.join(catalogs, `${locale}.json`))
      .pipe(Effect.flatMap(decodeCatalog));
    const strings = Object.fromEntries(
      keys.filter((key) => key in catalog).map((key) => [key, catalog[key]]),
    );
    translations.push(
      `    ${yield* encodeString(locale)}: ${yield* encodeString(yield* encodeCatalog(strings))}`,
    );
  }

  // Each catalog stays JSON text: the app writes the active one straight into the page.
  yield* fs.writeFileString(
    outputFile,
    `{\n  "js": ${yield* encodeString(js)},\n  "translations": {\n${translations.join(",\n")}\n  }\n}\n`,
  );
  yield* Effect.log(
    `Wrote ${path.relative(rootDir, outputFile)} (${(Buffer.byteLength(js) / 1024).toFixed(1)} KB minified)`,
  );
});

generateMobileWrapped().pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
