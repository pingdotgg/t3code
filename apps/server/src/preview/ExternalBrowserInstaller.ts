import {
  ExternalBrowserInstallError,
  type ExternalBrowserInstallResult,
  ExternalBrowserTarget,
  externalBrowserExtensionArchivePath,
  externalBrowserInstallScriptPath,
} from "@t3tools/contracts/externalBrowser";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";

// The extension is built by apps/browser-extension and shipped inside the server, so every
// environment can hand out the build that speaks its own protocol version.

/** Where apps/browser-extension's build leaves each target, for a server run from source. */
const SOURCE_DIRECTORIES: Record<ExternalBrowserTarget, string> = {
  chromium: "dist",
  firefox: "dist-firefox",
  safari: "dist-safari",
};

// The origin goes into a shell script, so it may hold nothing a shell reads as syntax.
const SHELL_SAFE_ORIGIN = /^https?:\/\/[A-Za-z0-9._:[\]-]+$/;

const NEXT_STEPS: Record<ExternalBrowserTarget, ReadonlyArray<string>> = {
  chromium: [
    "1. Open chrome://extensions and turn on Developer mode.",
    '2. Choose "Load unpacked" and pick the folder above.',
    "   If it is already loaded from there, press its reload button instead.",
    "3. Click the T3 Code icon in the toolbar and pair it with your environment.",
  ],
  firefox: [
    "1. Open about:debugging#/runtime/this-firefox.",
    '2. Choose "Load Temporary Add-on" and pick manifest.json in the folder above.',
    "   Firefox forgets a temporary add-on when it quits, so load it again after a restart.",
    "3. Click the T3 Code icon in the toolbar and pair it with your environment.",
  ],
  safari: [
    "Safari runs a web extension only from inside an app, which Xcode builds:",
    '1. xcrun safari-web-extension-converter "$DEST" --macos-only --app-name "T3 Code for Safari"',
    "2. Run the Xcode project it opens.",
    "3. In Safari, allow unsigned extensions in the Develop menu, then turn the extension on",
    "   in Settings > Extensions.",
    "4. Click the T3 Code icon in the toolbar and pair it with your environment.",
  ],
};

const installScript = (target: ExternalBrowserTarget, origin: string) =>
  [
    "#!/bin/sh",
    "set -eu",
    `DEST="\${T3_BROWSER_EXTENSION_DIR:-$HOME/.t3/browser-extension/${target}}"`,
    'ARCHIVE="$(mktemp)"',
    "trap 'rm -f \"$ARCHIVE\"' EXIT",
    `curl -fsSL "${origin}${externalBrowserExtensionArchivePath(target)}" -o "$ARCHIVE"`,
    'mkdir -p "$DEST"',
    // Unpacked over the last install, so a browser that loaded this folder only needs a reload.
    'unzip -oq "$ARCHIVE" -d "$DEST"',
    'echo "The T3 Code extension is in $DEST"',
    ...NEXT_STEPS[target].map((line) => `echo "${line.replaceAll('"', '\\"')}"`),
    "",
  ].join("\n");

export class ExternalBrowserInstaller extends Context.Service<
  ExternalBrowserInstaller,
  {
    /** Unpacks the extension on this machine, for a browser that runs here. */
    readonly install: (
      target: ExternalBrowserTarget,
    ) => Effect.Effect<ExternalBrowserInstallResult, ExternalBrowserInstallError>;
    /** The zip a browser on another machine downloads. */
    readonly archivePath: (
      target: ExternalBrowserTarget,
    ) => Effect.Effect<string, ExternalBrowserInstallError>;
  }
>()("t3/preview/ExternalBrowserInstaller") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;

  const locate = Effect.fn("ExternalBrowserInstaller.locate")(function* (
    target: ExternalBrowserTarget,
  ) {
    // Electron reads files inside its archive but cannot copy a folder out of one or open a
    // handle there, so the desktop build keeps the extension unpacked beside the archive.
    const bundled = path.join(
      import.meta.dirname.replace(/\.asar(?=[\\/])/, ".asar.unpacked"),
      "browser-extension",
    );
    const source = path.join(import.meta.dirname, "../../../browser-extension");
    const candidates = [
      { directory: path.join(bundled, target), archive: path.join(bundled, `${target}.zip`) },
      {
        directory: path.join(source, SOURCE_DIRECTORIES[target]),
        archive: path.join(source, "dist-zip", `${target}.zip`),
      },
    ];
    for (const candidate of candidates) {
      const found = yield* fileSystem
        .exists(path.join(candidate.directory, "manifest.json"))
        .pipe(Effect.orElseSucceed(() => false));
      if (found) return candidate;
    }
    return yield* new ExternalBrowserInstallError({ target, reason: "notBundled" });
  });

  // The macOS desktop app carries the Safari build as a signed app extension, which Safari
  // lists on its own (see scripts/build-desktop-artifact.ts).
  const macApp = /^(.+\.app)\/Contents\/Resources\/app\.asar\//.exec(import.meta.dirname)?.[1];
  const safariAppExtension =
    macApp === undefined
      ? undefined
      : path.join(macApp, "Contents/PlugIns/T3SafariExtension.appex");

  const install: ExternalBrowserInstaller["Service"]["install"] = Effect.fn(
    "ExternalBrowserInstaller.install",
  )(function* (target) {
    if (target === "safari" && safariAppExtension !== undefined) {
      const inApp = yield* fileSystem
        .exists(path.join(safariAppExtension, "Contents/Info.plist"))
        .pipe(Effect.orElseSucceed(() => false));
      if (inApp) return { target, directory: safariAppExtension, inApp };
    }
    const { directory: source } = yield* locate(target);
    const directory = path.join(config.baseDir, "browser-extension", target);
    // Copied over the last install, so a browser that loaded this folder only needs a reload.
    yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
      Effect.andThen(fileSystem.copy(source, directory, { overwrite: true })),
      Effect.mapError(
        (cause) => new ExternalBrowserInstallError({ target, reason: "writeFailed", cause }),
      ),
    );
    return { target, directory };
  });

  const archivePath: ExternalBrowserInstaller["Service"]["archivePath"] = Effect.fn(
    "ExternalBrowserInstaller.archivePath",
  )(function* (target) {
    const { archive } = yield* locate(target);
    const found = yield* fileSystem.exists(archive).pipe(Effect.orElseSucceed(() => false));
    return found
      ? archive
      : yield* new ExternalBrowserInstallError({ target, reason: "notBundled" });
  });

  return ExternalBrowserInstaller.of({ install, archivePath });
});

export const layer = Layer.effect(ExternalBrowserInstaller, make);

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/**
 * The extension and its install scripts, for a browser on a machine that has no T3 Code. Both
 * are public: the extension is this repository's own code, and pairing is what grants access.
 */
export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const installer = yield* ExternalBrowserInstaller;
    const platform = yield* Effect.context<
      HttpPlatform.HttpPlatform | FileSystem.FileSystem | Path.Path
    >();
    for (const target of ExternalBrowserTarget.literals) {
      yield* router.add(
        "GET",
        externalBrowserExtensionArchivePath(target),
        installer.archivePath(target).pipe(
          Effect.flatMap((archive) =>
            HttpServerResponse.file(archive, {
              headers: {
                ...NO_STORE,
                "content-type": "application/zip",
                "content-disposition": `attachment; filename="t3-code-${target}.zip"`,
              },
            }),
          ),
          Effect.catchTags({
            ExternalBrowserInstallError: (error) =>
              Effect.succeed(HttpServerResponse.text(error.message, { status: 404 })),
          }),
          Effect.provideContext(platform),
        ),
      );
      yield* router.add(
        "GET",
        externalBrowserInstallScriptPath(target),
        Effect.gen(function* () {
          const origin = Option.getOrUndefined(
            Option.map(requestUrl(yield* HttpServerRequest.HttpServerRequest), (url) => url.origin),
          );
          return origin !== undefined && SHELL_SAFE_ORIGIN.test(origin)
            ? HttpServerResponse.text(installScript(target, origin), {
                headers: NO_STORE,
                contentType: "text/x-shellscript; charset=utf-8",
              })
            : HttpServerResponse.text("Bad Request", { status: 400 });
        }),
      );
    }
  }),
);
