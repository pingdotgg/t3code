import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import {
  StudioError,
  studioApp,
  studioAppBasePath,
  studioBundleAssetName,
  type StudioAppId,
  type StudioInstallAppResult,
} from "@t3tools/contracts/studio";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { openZipArchive } from "../zipArchive.ts";

/** Public, so the server downloads without credentials. Overridable for tests and local mirrors. */
const DEFAULT_MIRROR_URL = "https://github.com/Truly-Free-Inc/hub-studio/releases/download";
export const STUDIO_MIRROR_URL_VARIABLE = "T3CODE_STUDIO_MIRROR_URL";
export const studioMirrorUrl = (override: string | undefined) =>
  (override || DEFAULT_MIRROR_URL).replace(/\/+$/, "");
const INSTALLED_MARKER = ".studio-installed";
// VectorCraft, the largest, unpacks to ~250 MB in ~1,200 files.
const MAX_ENTRIES = 20_000;
const MAX_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

export class StudioInstallError extends Schema.TaggedError<StudioInstallError>()(
  "StudioInstallError",
  {
    appId: Schema.String,
    stage: Schema.Literals(["download", "unpack"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.stage === "download"
      ? `Could not download ${this.appId} from the Studio mirror.`
      : `The ${this.appId} bundle from the Studio mirror could not be unpacked.`;
  }
}

/**
 * Cached web builds of the Studio apps. `install` fetches a pinned build once; `resolveFile` serves
 * only files of a build that finished installing, so the public route never starts a download.
 */
export class StudioBundles extends Context.Service<
  StudioBundles,
  {
    readonly install: (appId: StudioAppId) => Effect.Effect<void, StudioInstallError>;
    readonly isInstalled: (appId: StudioAppId) => Effect.Effect<boolean>;
    /** Installs the app for a client or agent when Studio is on, and says where it is served. */
    readonly prepare: (appId: StudioAppId) => Effect.Effect<StudioInstallAppResult, StudioError>;
    readonly enabled: Effect.Effect<boolean>;
    /** The absolute path of an installed build's file, or undefined when it is not one. */
    readonly resolveFile: (input: {
      readonly appId: StudioAppId;
      readonly version: string;
      readonly relativePath: string;
    }) => Effect.Effect<string | undefined>;
  }
>()("t3/studio/StudioBundles") {}

/** A path inside an archive or a URL, as segments, or undefined when it could escape its root. */
function safeRelativeSegments(relativePath: string): ReadonlyArray<string> | undefined {
  if (relativePath.includes("\\") || relativePath.includes("\0")) return undefined;
  const segments = relativePath.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) return undefined;
  return segments.every((segment) => segment !== "." && segment !== "..") ? segments : undefined;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const root = path.join(config.stateDir, "studio");
  const env = yield* HostProcess.Environment;
  const mirrorUrl = studioMirrorUrl(env[STUDIO_MIRROR_URL_VARIABLE]);
  const installing = new Map<StudioAppId, Deferred.Deferred<void, StudioInstallError>>();

  const versionDirectory = (appId: StudioAppId, version: string) => path.join(root, appId, version);

  const isInstalled = (appId: StudioAppId) =>
    fs
      .exists(path.join(versionDirectory(appId, studioApp(appId).version), INSTALLED_MARKER))
      .pipe(Effect.orElseSucceed(() => false));

  const download = Effect.fn("StudioBundles.download")(
    function* (appId: StudioAppId, archivePath: string) {
      const app = studioApp(appId);
      const url = `${mirrorUrl}/${app.id}-v${app.version}/${studioBundleAssetName(app)}`;
      const response = yield* http
        .execute(HttpClientRequest.get(url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      yield* response.stream.pipe(Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })));
    },
    Effect.timeout("15 minutes"),
    (effect, appId) =>
      Effect.mapError(
        effect,
        (cause) => new StudioInstallError({ appId, stage: "download", cause }),
      ),
  );

  // A mirror zip holds one top folder, whatever its name (a hub build keeps upstream's); its
  // contents become the build root.
  const unpack = Effect.fn("StudioBundles.unpack")(
    function* (appId: StudioAppId, archivePath: string, destination: string) {
      const unsafe = new StudioInstallError({ appId, stage: "unpack" });
      const archive = yield* openZipArchive(
        archivePath,
        (_detail, cause) => new StudioInstallError({ appId, stage: "unpack", cause }),
      );
      if (archive.entryCount > MAX_ENTRIES) return yield* unsafe;
      yield* fs.makeDirectory(destination, { recursive: true });
      let topFolder: string | undefined;
      let total = 0;
      for (;;) {
        const entry = yield* archive.next;
        if (!entry) break;
        const segments = safeRelativeSegments(entry.fileName);
        if (!segments) return yield* unsafe;
        topFolder ??= segments[0];
        if (segments[0] !== topFolder) return yield* unsafe;
        const inner = segments.slice(1);
        if (entry.fileName.endsWith("/")) {
          if (inner.length > 0)
            yield* fs.makeDirectory(path.join(destination, ...inner), { recursive: true });
          continue;
        }
        total += entry.uncompressedSize;
        if (
          inner.length === 0 ||
          entry.uncompressedSize > MAX_ENTRY_BYTES ||
          total > MAX_TOTAL_BYTES ||
          (entry.generalPurposeBitFlag & 1) !== 0 ||
          ![0, 8].includes(entry.compressionMethod)
        )
          return yield* unsafe;
        const target = path.join(destination, ...inner);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* Effect.gen(function* () {
          const readable = yield* archive.streamEntry(entry);
          yield* EffectNodeStream.fromReadable<Uint8Array, StudioInstallError>({
            evaluate: () => readable,
            onError: (cause) => new StudioInstallError({ appId, stage: "unpack", cause }),
          }).pipe(Stream.run(fs.sink(target, { flag: "wx", mode: 0o600 })));
        }).pipe(Effect.scoped);
      }
      if (!(yield* fs.exists(path.join(destination, "index.html")))) return yield* unsafe;
    },
    Effect.scoped,
    (effect, appId) =>
      Effect.mapError(effect, (cause) =>
        cause._tag === "StudioInstallError"
          ? cause
          : new StudioInstallError({ appId, stage: "unpack", cause }),
      ),
  );

  // Staging shares the install directory's filesystem so publishing is one rename.
  const installOnce = Effect.fn("StudioBundles.installOnce")(
    function* (appId: StudioAppId) {
      const app = studioApp(appId);
      const appDirectory = path.join(root, appId);
      yield* fs.makeDirectory(appDirectory, { recursive: true });
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: appDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, "bundle.zip");
      const unpacked = path.join(staging, "bundle");
      yield* download(appId, archivePath);
      yield* unpack(appId, archivePath, unpacked);
      yield* fs.writeFileString(path.join(unpacked, INSTALLED_MARKER), app.version, {
        mode: 0o600,
      });
      const target = versionDirectory(appId, app.version);
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.rename(unpacked, target);
      // Older versions are dead weight once the pinned one is in place.
      for (const name of yield* fs.readDirectory(appDirectory)) {
        if (name !== app.version && !name.startsWith(".install-"))
          yield* fs.remove(path.join(appDirectory, name), { recursive: true, force: true });
      }
    },
    Effect.scoped,
    (effect, appId) =>
      Effect.mapError(effect, (cause) =>
        cause._tag === "StudioInstallError"
          ? cause
          : new StudioInstallError({ appId, stage: "unpack", cause }),
      ),
  );

  const install = Effect.fn("StudioBundles.install")(function* (appId: StudioAppId) {
    for (;;) {
      const running = installing.get(appId);
      if (running) {
        const exit = yield* Effect.exit(Deferred.await(running));
        if (Exit.isSuccess(exit)) return;
        // The run's owner was interrupted (its client went away), not this caller: install anew.
        if (Cause.hasInterruptsOnly(exit.cause)) continue;
        return yield* Effect.failCause(exit.cause);
      }
      if (yield* isInstalled(appId)) return;
      if (!installing.has(appId)) break;
    }
    const done = yield* Deferred.make<void, StudioInstallError>();
    installing.set(appId, done);
    // On interruption too, or every later install of this app would wait forever.
    return yield* installOnce(appId).pipe(
      Effect.tapError((error) => Effect.logWarning("Studio app install failed.", error)),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          installing.delete(appId);
          return Deferred.done(done, exit);
        }),
      ),
    );
  });

  const resolveFile = Effect.fn("StudioBundles.resolveFile")(function* (input: {
    readonly appId: StudioAppId;
    readonly version: string;
    readonly relativePath: string;
  }) {
    if (studioApp(input.appId).version !== input.version) return undefined;
    const segments = safeRelativeSegments(input.relativePath);
    if (!segments || segments[0] === INSTALLED_MARKER) return undefined;
    if (!(yield* isInstalled(input.appId))) return undefined;
    const file = path.join(versionDirectory(input.appId, input.version), ...segments);
    const info = yield* fs.stat(file).pipe(Effect.option);
    return info._tag === "Some" && info.value.type === "File" ? file : undefined;
  });

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.studioEnabled),
    Effect.orElseSucceed(() => false),
  );

  const prepare = Effect.fn("StudioBundles.prepare")(function* (appId: StudioAppId) {
    if (!(yield* enabled))
      return yield* new StudioError({
        message: "Studio is off on this server. Turn it on in Settings → Labs → Studio.",
      });
    yield* install(appId).pipe(
      Effect.mapError((error) => new StudioError({ message: error.message, cause: error })),
    );
    return { basePath: studioAppBasePath(studioApp(appId)) };
  });

  return StudioBundles.of({ install, isInstalled, resolveFile, prepare, enabled });
});

export const layer = Layer.effect(StudioBundles, make);
