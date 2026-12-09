import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export interface DesktopIconPaths {
  readonly ico: Option.Option<string>;
  readonly icns: Option.Option<string>;
  readonly png: Option.Option<string>;
}

export class DesktopAssetProbeError extends Schema.TaggedError<DesktopAssetProbeError>()(
  "DesktopAssetProbeError",
  {
    fileName: Schema.String,
    candidatePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to probe desktop asset "${this.fileName}" at ${this.candidatePath}.`;
  }
}

export class DesktopAssets extends Context.Service<
  DesktopAssets,
  {
    readonly iconPaths: Effect.Effect<DesktopIconPaths>;
    readonly resolveResourcePath: (
      fileName: string,
    ) => Effect.Effect<Option.Option<string>, DesktopAssetProbeError>;
  }
>()("@t3tools/desktop/app/DesktopAssets") {}

const resolveResourcePath = Effect.fn("desktop.assets.resolveResourcePath")(function* (
  fileName: string,
): Effect.fn.Return<
  Option.Option<string>,
  DesktopAssetProbeError,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const candidates = environment.resolveResourcePathCandidates(fileName);
  const checks = yield* Effect.forEach(
    candidates,
    (candidate) =>
      fileSystem
        .exists(candidate)
        .pipe(
          Effect.mapError(
            (cause) => new DesktopAssetProbeError({ fileName, candidatePath: candidate, cause }),
          ),
        ),
    { concurrency: "unbounded" },
  );
  const matchedIndex = checks.findIndex(Boolean);
  return matchedIndex >= 0 ? Option.some(candidates[matchedIndex]!) : Option.none<string>();
});

const sourceTreeIconFileNames = {
  dev: {
    ico: "blueprint-windows.ico",
    macPng: "blueprint-macos-1024.png",
    universalPng: "blueprint-universal-1024.png",
  },
  prod: {
    ico: "t3-black-windows.ico",
    macPng: "black-macos-1024.png",
    universalPng: "black-universal-1024.png",
  },
} as const;

function resolveSourceTreeIconPath(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  ext: keyof DesktopIconPaths,
): string | undefined {
  if (environment.isPackaged || ext === "icns") return undefined;
  const brand = environment.isDevelopment ? "dev" : "prod";
  const fileNames = sourceTreeIconFileNames[brand];
  const fileName =
    ext === "ico"
      ? fileNames.ico
      : environment.platform === "darwin"
        ? fileNames.macPng
        : fileNames.universalPng;
  return environment.path.join(environment.rootDir, "assets", brand, fileName);
}

const resolveIconPath = Effect.fn("desktop.assets.resolveIconPath")(function* (
  ext: keyof DesktopIconPaths,
): Effect.fn.Return<
  Option.Option<string>,
  DesktopAssetProbeError,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const sourceTreeIconPath = resolveSourceTreeIconPath(environment, ext);
  if (sourceTreeIconPath !== undefined) {
    const sourceTreeIconExists = yield* fileSystem.exists(sourceTreeIconPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopAssetProbeError({
            fileName: `icon.${ext}`,
            candidatePath: sourceTreeIconPath,
            cause,
          }),
      ),
    );
    if (sourceTreeIconExists) {
      return Option.some(sourceTreeIconPath);
    }
  }

  return yield* resolveResourcePath(`icon.${ext}`);
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const context = yield* Effect.context<
    FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
  >();
  // Defer icon filesystem probes until the first caller requests them so layer construction stays off the pre-ready path.
  // Linux only consumes PNG window icons; skip unnecessary .ico and .icns filesystem probes there.
  const iconPaths = yield* Effect.cached(
    Effect.all(
      [
        environment.platform === "linux"
          ? Effect.succeed(Option.none<string>())
          : resolveIconPath("ico"),
        environment.platform === "linux"
          ? Effect.succeed(Option.none<string>())
          : resolveIconPath("icns"),
        resolveIconPath("png"),
      ] as const,
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([ico, icns, png]): DesktopIconPaths => ({ ico, icns, png })),
      Effect.provide(context),
    ),
  );

  return DesktopAssets.of({
    iconPaths: iconPaths.pipe(Effect.orDie),
    resolveResourcePath: Effect.fn("desktop.assets.resolveResourcePath.scoped")(
      function* (fileName) {
        return yield* resolveResourcePath(fileName).pipe(Effect.provide(context));
      },
    ),
  });
});

export const layer = Layer.effect(DesktopAssets, make);
