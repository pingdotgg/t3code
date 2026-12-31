import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import {
  ExternalBrowserInstallError,
  type ExternalBrowserInstallResult,
  type ExternalBrowsersDisabledError,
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
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requireExternalBrowsers } from "./externalBrowsersLab.ts";

// The extension is built by apps/browser-extension and shipped inside the server, so every
// environment can hand out the build that speaks its own protocol version.

/** Where apps/browser-extension's build leaves each target, for a server run from source. */
const SOURCE_DIRECTORIES: Record<ExternalBrowserTarget, string> = {
  chromium: "dist",
  firefox: "dist-firefox",
  safari: "dist-safari",
};

/**
 * Written into each folder T3 installs, last, so it marks a complete copy that T3 owns and
 * keeps current. Folders without one are the user's, and are never touched.
 */
const MARKER_FILE = ".t3-installed.json";
const InstalledMarker = Schema.fromJsonString(
  Schema.Struct({ target: ExternalBrowserTarget, version: Schema.String }),
);
const decodeMarker = Schema.decodeUnknownOption(InstalledMarker);
const encodeMarker = Schema.encodeSync(InstalledMarker);
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      version_name: Schema.optional(Schema.String),
    }),
  ),
);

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
    ) => Effect.Effect<
      ExternalBrowserInstallResult,
      ExternalBrowserInstallError | ExternalBrowsersDisabledError
    >;
    /**
     * Replaces each folder T3 installed with the build this server ships, where it differs. Runs
     * while Labs has the user's browsers off too, so one that returns finds the current build.
     */
    readonly syncInstalled: Effect.Effect<void>;
    /** The build in the folders T3 installed on this machine, if it installed any. */
    readonly installedVersion: Effect.Effect<string | undefined>;
    /** The zip a browser on another machine downloads. */
    readonly archivePath: (
      target: ExternalBrowserTarget,
    ) => Effect.Effect<string, ExternalBrowserInstallError | ExternalBrowsersDisabledError>;
  }
>()("t3/preview/ExternalBrowserInstaller") {}

const make = Effect.fn("ExternalBrowserInstaller.make")(function* (
  bundledRoot: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const requireEnabled = Effect.provideService(
    requireExternalBrowsers,
    ServerSettings.ServerSettingsService,
    yield* ServerSettings.ServerSettingsService,
  );

  const locate = Effect.fn("ExternalBrowserInstaller.locate")(function* (
    target: ExternalBrowserTarget,
  ) {
    // Electron reads files inside its archive but cannot copy a folder out of one or open a
    // handle there, so the desktop build keeps the extension unpacked beside the archive.
    const bundled =
      bundledRoot ??
      path.join(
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

  const root = path.join(config.baseDir, "browser-extension");
  // An install and the startup sync never write the same folder at once.
  const writing = yield* Semaphore.make(1);

  const readMarker = (target: ExternalBrowserTarget) =>
    fileSystem.readFileString(path.join(root, target, MARKER_FILE)).pipe(
      Effect.map((text) => decodeMarker(text).pipe(Option.filter((m) => m.target === target))),
      Effect.orElseSucceed(() => Option.none()),
    );

  const readManifest = (directory: string) =>
    fileSystem.readFileString(path.join(directory, "manifest.json")).pipe(
      Effect.map(decodeManifest),
      Effect.orElseSucceed(() => Option.none()),
    );

  /**
   * Refuses a folder an install would delete that is not T3's. Previews installed without a
   * marker, so an unmarked one is still T3's when it holds this extension; an empty one is free.
   */
  const assertReplaceable = Effect.fn("ExternalBrowserInstaller.assertReplaceable")(function* (
    target: ExternalBrowserTarget,
    source: string,
  ) {
    if (Option.isSome(yield* readMarker(target))) return;
    const directory = path.join(root, target);
    const entries = yield* fileSystem.readDirectory(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
      Effect.mapError(
        (cause) => new ExternalBrowserInstallError({ target, reason: "writeFailed", cause }),
      ),
    );
    if (entries.length === 0) return;
    const [shipped, present] = yield* Effect.all([readManifest(source), readManifest(directory)]);
    if (Option.isSome(present) && present.value.name === Option.getOrUndefined(shipped)?.name)
      return;
    return yield* new ExternalBrowserInstallError({ target, reason: "folderInUse", directory });
  });

  /**
   * The full version of the build. Only Chromium's manifest has room for it, so the others, which
   * come from the same build, are told apart by that one: their own is the same for each nightly.
   */
  const shippedVersion = Effect.fn("ExternalBrowserInstaller.shippedVersion")(function* (
    target: ExternalBrowserTarget,
    source: string,
  ) {
    const manifest = yield* readManifest(source);
    if (Option.isNone(manifest)) {
      return yield* new ExternalBrowserInstallError({ target, reason: "notBundled" });
    }
    const chromium = yield* locate("chromium").pipe(
      Effect.flatMap(({ directory }) => readManifest(directory)),
      Effect.orElseSucceed(() => Option.none()),
    );
    return (
      manifest.value.version_name ??
      Option.getOrUndefined(chromium)?.version_name ??
      manifest.value.version
    );
  });

  // "Load unpacked" keeps the folder's path, so the new build is assembled beside it and renamed
  // into place: a browser that reloads meanwhile sees the old build or the new one, never a mix.
  const replace = Effect.fn("ExternalBrowserInstaller.replace")(
    function* (target: ExternalBrowserTarget, source: string, version: string) {
      const directory = path.join(root, target);
      yield* fileSystem.makeDirectory(root, { recursive: true });
      const next = yield* fileSystem.makeTempDirectory({
        directory: root,
        prefix: `.${target}-`,
      });
      const previous = `${next}-previous`;
      yield* Effect.gen(function* () {
        yield* fileSystem.copy(source, next, { overwrite: true });
        yield* fileSystem.writeFileString(
          path.join(next, MARKER_FILE),
          encodeMarker({ target, version }),
        );
        const existed = yield* fileSystem.exists(directory);
        if (existed) yield* fileSystem.rename(directory, previous);
        yield* fileSystem
          .rename(next, directory)
          .pipe(
            Effect.tapError(() =>
              existed ? Effect.ignore(fileSystem.rename(previous, directory)) : Effect.void,
            ),
          );
      }).pipe(Effect.ensuring(Effect.ignore(fileSystem.remove(next, { recursive: true }))));
      yield* Effect.ignore(fileSystem.remove(previous, { recursive: true }));
    },
    (effect, target) =>
      Effect.mapError(
        effect,
        (cause) => new ExternalBrowserInstallError({ target, reason: "writeFailed", cause }),
      ),
    writing.withPermits(1),
  );

  const install: ExternalBrowserInstaller["Service"]["install"] = Effect.fn(
    "ExternalBrowserInstaller.install",
  )(function* (target) {
    yield* requireEnabled;
    if (target === "safari" && safariAppExtension !== undefined) {
      const inApp = yield* fileSystem
        .exists(path.join(safariAppExtension, "Contents/Info.plist"))
        .pipe(Effect.orElseSucceed(() => false));
      if (inApp) return { target, directory: safariAppExtension, inApp };
    }
    const { directory: source } = yield* locate(target);
    const version = yield* shippedVersion(target, source);
    yield* assertReplaceable(target, source);
    yield* replace(target, source, version);
    return { target, directory: path.join(root, target) };
  });

  const syncTarget = Effect.fn("ExternalBrowserInstaller.syncTarget")(
    function* (target: ExternalBrowserTarget) {
      const marker = yield* readMarker(target);
      if (Option.isNone(marker)) return;
      const { directory: source } = yield* locate(target);
      const version = yield* shippedVersion(target, source);
      if (version === marker.value.version) return;
      yield* replace(target, source, version);
      yield* Effect.logInfo("Updated the browser extension T3 Code installed", {
        target,
        from: marker.value.version,
        to: version,
      });
    },
    (effect, target) =>
      Effect.catchTags(effect, {
        ExternalBrowserInstallError: (error) =>
          Effect.logWarning("The installed browser extension was not updated", {
            target,
            reason: error.reason,
            cause: error.cause,
          }),
      }),
  );

  const syncInstalled = Effect.forEach(ExternalBrowserTarget.literals, syncTarget, {
    discard: true,
  }).pipe(Effect.withSpan("ExternalBrowserInstaller.syncInstalled"));

  // Every target is written from one build, so the first marker speaks for the rest.
  const installedVersion = Effect.forEach(ExternalBrowserTarget.literals, readMarker).pipe(
    Effect.map((markers) => Option.getOrUndefined(Option.firstSomeOf(markers))?.version),
  );

  const archivePath: ExternalBrowserInstaller["Service"]["archivePath"] = Effect.fn(
    "ExternalBrowserInstaller.archivePath",
  )(function* (target) {
    yield* requireEnabled;
    const { archive } = yield* locate(target);
    const found = yield* fileSystem.exists(archive).pipe(Effect.orElseSucceed(() => false));
    return found
      ? archive
      : yield* new ExternalBrowserInstallError({ target, reason: "notBundled" });
  });

  return ExternalBrowserInstaller.of({ install, syncInstalled, installedVersion, archivePath });
});

export const layer = Layer.effect(ExternalBrowserInstaller, make(undefined));

/** Ships the builds in `bundledRoot`, laid out as in a packaged server: one folder per target. */
export const layerTest = (bundledRoot: string) =>
  Layer.effect(ExternalBrowserInstaller, make(bundledRoot));

/** Brings the folders T3 installed up to this server's build once the server is active. */
export const layerSync = Layer.effectDiscard(
  Effect.gen(function* () {
    const installer = yield* ExternalBrowserInstaller;
    yield* forkParked(installer.syncInstalled);
  }),
);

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
            ExternalBrowsersDisabledError: (error) =>
              Effect.succeed(HttpServerResponse.text(error.message, { status: 403 })),
          }),
          Effect.provideContext(platform),
        ),
      );
      yield* router.add(
        "GET",
        externalBrowserInstallScriptPath(target),
        Effect.gen(function* () {
          yield* requireExternalBrowsers;
          const origin = Option.getOrUndefined(
            Option.map(requestUrl(yield* HttpServerRequest.HttpServerRequest), (url) => url.origin),
          );
          return origin !== undefined && SHELL_SAFE_ORIGIN.test(origin)
            ? HttpServerResponse.text(installScript(target, origin), {
                headers: NO_STORE,
                contentType: "text/x-shellscript; charset=utf-8",
              })
            : HttpServerResponse.text("Bad Request", { status: 400 });
        }).pipe(
          Effect.catchTags({
            ExternalBrowsersDisabledError: (error) =>
              Effect.succeed(HttpServerResponse.text(error.message, { status: 403 })),
          }),
        ),
      );
    }
  }),
);
