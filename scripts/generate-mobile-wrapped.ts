#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { build } from "esbuild";

class MobileWrappedBuildError extends Schema.TaggedError<MobileWrappedBuildError>()(
  "MobileWrappedBuildError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String));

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
          "gt-react": path.join(rootDir, "apps/web/src/components/wrapped/mobileGtShim.tsx"),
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

  const source = `{"js":${encodeJsonString(js)}}\n`;

  yield* fs.writeFileString(outputFile, source);
  yield* Effect.log(
    `Wrote ${path.relative(rootDir, outputFile)} (${(Buffer.byteLength(js) / 1024).toFixed(1)} KB minified)`,
  );
});

generateMobileWrapped().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
