import {
  type StudioPackCredit,
  StudioPackEntry,
  studioPackBasePath,
} from "@t3tools/contracts/studio";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes a download chunk by chunk; Effect's crypto takes whole buffers.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import { STUDIO_MIRROR_URL_VARIABLE, studioMirrorUrl } from "./StudioBundles.ts";

const CATALOG_URL_VARIABLE = "T3CODE_STUDIO_PACKS_CATALOG_URL";
const CATALOG_TAG = "packs-catalog-v1";
const CATALOG_TTL = Duration.hours(1);
const INSTALLED_MARKER = ".studio-installed";
const MANIFEST = "pack.json";
// The largest pack is 273 MiB; nothing bigger is downloaded, whatever the catalog says.
const MAX_PACK_BYTES = 512 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 1024 * 1024;

export class StudioPackError extends Schema.TaggedError<StudioPackError>()("StudioPackError", {
  reason: Schema.Literals(["unknown-pack", "catalog", "download", "verify", "too-large"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A catalog pack, whether it is installed at the catalog's sha, and bytes received while installing. */
export interface StudioPackListing {
  readonly entry: StudioPackEntry;
  readonly installed: boolean;
  readonly receivedBytes?: number | undefined;
}

export type StudioPackReady =
  | { readonly status: "installed"; readonly entry: StudioPackEntry; readonly path: string }
  | {
      readonly status: "installing";
      readonly entry: StudioPackEntry;
      readonly receivedBytes: number;
    };

/**
 * Free instrument packs from the hub-studio mirror. `ensure` downloads a pack once, in a fiber the
 * service owns so a caller that stops waiting never wastes the download; `resolveFile` and
 * `credits` read only what finished installing, so the public route never starts a download.
 */
export class StudioPacks extends Context.Service<
  StudioPacks,
  {
    readonly list: Effect.Effect<ReadonlyArray<StudioPackListing>, StudioPackError>;
    /** Installs `id` if needed and waits up to `wait` for it; the download goes on past that. */
    readonly ensure: (
      id: string,
      wait: Duration.Input,
    ) => Effect.Effect<StudioPackReady, StudioPackError>;
    readonly resolveFile: (input: {
      readonly id: string;
      readonly version: string;
      readonly relativePath: string;
    }) => Effect.Effect<string | undefined>;
    /** Installed packs' credits, from their manifests on disk. */
    readonly credits: Effect.Effect<ReadonlyArray<StudioPackCredit>>;
  }
>()("t3/studio/StudioPacks") {}

const isStudioPackError = Schema.is(StudioPackError);
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const decodeEntry = Schema.decodeUnknownOption(StudioPackEntry);
const ManifestJson = Schema.fromJsonString(StudioPackEntry);
const encodeManifest = Schema.encodeEffect(ManifestJson);
const decodeManifest = Schema.decodeEffect(ManifestJson);

/** The catalog's valid packs; a malformed entry is skipped rather than failing the rest. */
function parseStudioPackCatalog(raw: unknown): ReadonlyArray<StudioPackEntry> {
  const packs =
    typeof raw === "object" && raw !== null && Array.isArray((raw as { packs?: unknown }).packs)
      ? ((raw as { packs: ReadonlyArray<unknown> }).packs ?? [])
      : [];
  const seen = new Set<string>();
  return packs.flatMap((candidate) => {
    const entry = Option.getOrUndefined(decodeEntry(candidate));
    if (entry === undefined || seen.has(entry.id)) return [];
    seen.add(entry.id);
    return [entry];
  });
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const env = yield* HostProcess.Environment;
  const serviceScope = yield* Effect.scope;
  const mirrorUrl = studioMirrorUrl(env[STUDIO_MIRROR_URL_VARIABLE]);
  const catalogUrl = env[CATALOG_URL_VARIABLE] || `${mirrorUrl}/${CATALOG_TAG}/catalog.json`;
  const root = path.join(config.stateDir, "studio", "packs");

  let cached: { readonly at: number; readonly packs: ReadonlyArray<StudioPackEntry> } | undefined;
  const installing = new Map<
    string,
    {
      readonly done: Deferred.Deferred<string, StudioPackError>;
      readonly progress: { bytes: number };
    }
  >();

  const fetchCatalog = http.execute(HttpClientRequest.get(catalogUrl)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.json),
    Effect.map(parseStudioPackCatalog),
    Effect.timeout("30 seconds"),
  );

  // A stale catalog beats none: installed packs stay usable while GitHub is unreachable.
  const catalog = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached && now - cached.at < Duration.toMillis(CATALOG_TTL)) return cached.packs;
    const fetched = yield* fetchCatalog.pipe(Effect.option);
    if (Option.isSome(fetched)) {
      cached = { at: now, packs: fetched.value };
      return fetched.value;
    }
    if (cached) return cached.packs;
    return yield* new StudioPackError({
      reason: "catalog",
      message:
        "Couldn't read the instrument pack catalog. Check the server's connection and retry.",
    });
  });

  const versionDirectory = (entry: Pick<StudioPackEntry, "id" | "version">) =>
    path.join(root, entry.id, entry.version);

  const installedPath = Effect.fn("StudioPacks.installedPath")(function* (entry: StudioPackEntry) {
    const marker = yield* fs
      .readFileString(path.join(versionDirectory(entry), INSTALLED_MARKER))
      .pipe(Effect.option);
    return Option.isSome(marker) && marker.value === entry.sha256
      ? path.join(versionDirectory(entry), entry.asset)
      : undefined;
  });

  const findEntry = Effect.fn("StudioPacks.findEntry")(function* (id: string) {
    const entry = (yield* catalog).find((candidate) => candidate.id === id);
    if (entry === undefined) {
      return yield* new StudioPackError({
        reason: "unknown-pack",
        message: `There is no instrument pack ${id.slice(0, 80)}.`,
      });
    }
    return entry;
  });

  /** Streams one mirror asset to `target`, refusing past `sizeBytes` and on a sha mismatch. */
  const download = Effect.fn("StudioPacks.download")(function* (
    file: {
      readonly tag: string;
      readonly asset: string;
      readonly sizeBytes: number;
      readonly sha256: string;
    },
    target: string,
    progress?: { bytes: number },
  ) {
    const url = `${mirrorUrl}/${file.tag}/${file.asset}`;
    const response = yield* http
      .execute(HttpClientRequest.get(url))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const hash = NodeCrypto.createHash("sha256");
    let received = 0;
    const tooLarge = new StudioPackError({
      reason: "too-large",
      message: `${file.asset} is larger than the catalog says; nothing was installed.`,
    });
    yield* response.stream.pipe(
      Stream.mapEffect((chunk) => {
        received += chunk.length;
        if (progress) progress.bytes = received;
        if (received > file.sizeBytes) return Effect.fail(tooLarge);
        hash.update(chunk);
        return Effect.succeed(chunk);
      }),
      Stream.run(fs.sink(target, { flag: "wx", mode: 0o600 })),
    );
    if (received !== file.sizeBytes || hash.digest("hex") !== file.sha256) {
      return yield* new StudioPackError({
        reason: "verify",
        message: `${file.asset} didn't match the catalog's checksum; nothing was installed.`,
      });
    }
  });

  const installOnce = Effect.fn("StudioPacks.installOnce")(
    function* (entry: StudioPackEntry, progress: { bytes: number }) {
      if (entry.sizeBytes > MAX_PACK_BYTES) {
        return yield* new StudioPackError({
          reason: "too-large",
          message: `${entry.name} is over the ${MAX_PACK_BYTES >> 20} MiB a pack may be.`,
        });
      }
      const packDirectory = path.join(root, entry.id);
      yield* fs.makeDirectory(packDirectory, { recursive: true });
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: packDirectory,
        prefix: ".install-",
      });
      const unpacked = path.join(staging, "pack");
      yield* fs.makeDirectory(unpacked);
      yield* download(entry, path.join(unpacked, entry.asset), progress);
      // An SF2's licence files are separate assets and travel beside it; an SFZ zip holds its own.
      for (const licence of entry.licenceFiles) {
        if (typeof licence === "string") continue;
        if (licence.sizeBytes > MAX_SIDECAR_BYTES) {
          return yield* new StudioPackError({
            reason: "too-large",
            message: `${licence.asset} is too large for a licence file.`,
          });
        }
        yield* download({ tag: entry.tag, ...licence }, path.join(unpacked, licence.asset));
      }
      yield* fs.writeFileString(path.join(unpacked, MANIFEST), yield* encodeManifest(entry), {
        mode: 0o600,
      });
      yield* fs.writeFileString(path.join(unpacked, INSTALLED_MARKER), entry.sha256, {
        mode: 0o600,
      });
      const target = versionDirectory(entry);
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.rename(unpacked, target);
      for (const name of yield* fs.readDirectory(packDirectory)) {
        if (name !== entry.version && !name.startsWith(".install-"))
          yield* fs.remove(path.join(packDirectory, name), { recursive: true, force: true });
      }
      return path.join(target, entry.asset);
    },
    Effect.scoped,
    // The install outlives its callers, so a stalled mirror must not hold the pack forever.
    Effect.timeout("30 minutes"),
    (effect, entry) =>
      Effect.mapError(effect, (cause) =>
        isStudioPackError(cause)
          ? cause
          : new StudioPackError({
              reason: "download",
              message: `Couldn't download ${entry.name} from the Studio mirror. Retry.`,
              cause,
            }),
      ),
  );

  /** The running install of `entry`, or a new one forked into the service's scope. */
  const startInstall = Effect.fn("StudioPacks.startInstall")(function* (entry: StudioPackEntry) {
    const running = installing.get(entry.id);
    if (running) return running;
    const started = {
      done: yield* Deferred.make<string, StudioPackError>(),
      progress: { bytes: 0 },
    };
    installing.set(entry.id, started);
    yield* installOnce(entry, started.progress).pipe(
      Effect.tapError((error) => Effect.logWarning("Studio pack install failed.", error)),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          installing.delete(entry.id);
          return Deferred.done(started.done, exit);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );
    return started;
  });

  const ensure = Effect.fn("StudioPacks.ensure")(function* (id: string, wait: Duration.Input) {
    const entry = yield* findEntry(id);
    const existing = yield* installedPath(entry);
    if (existing !== undefined && !installing.has(entry.id))
      return { status: "installed", entry, path: existing } satisfies StudioPackReady;
    const run = yield* startInstall(entry);
    const finished = yield* Deferred.await(run.done).pipe(Effect.timeoutOption(wait));
    return Option.isSome(finished)
      ? ({ status: "installed", entry, path: finished.value } satisfies StudioPackReady)
      : ({
          status: "installing",
          entry,
          receivedBytes: run.progress.bytes,
        } satisfies StudioPackReady);
  });

  const list = Effect.gen(function* () {
    const packs = yield* catalog;
    return yield* Effect.forEach(packs, (entry) =>
      Effect.map(installedPath(entry), (installed) => ({
        entry,
        installed: installed !== undefined,
        receivedBytes: installing.get(entry.id)?.progress.bytes,
      })),
    );
  });

  const resolveFile = Effect.fn("StudioPacks.resolveFile")(function* (input: {
    readonly id: string;
    readonly version: string;
    readonly relativePath: string;
  }) {
    if (!SEGMENT.test(input.id) || !SEGMENT.test(input.version)) return undefined;
    if (!SEGMENT.test(input.relativePath) || input.relativePath === INSTALLED_MARKER)
      return undefined;
    const directory = versionDirectory(input);
    if (
      !(yield* fs
        .exists(path.join(directory, INSTALLED_MARKER))
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return undefined;
    const file = path.join(directory, input.relativePath);
    const info = yield* fs.stat(file).pipe(Effect.option);
    return info._tag === "Some" && info.value.type === "File" ? file : undefined;
  });

  const readManifest = Effect.fn("StudioPacks.readManifest")(
    function* (directory: string) {
      if (!(yield* fs.exists(path.join(directory, INSTALLED_MARKER)))) return undefined;
      return yield* decodeManifest(yield* fs.readFileString(path.join(directory, MANIFEST)));
    },
    Effect.orElseSucceed(() => undefined),
  );

  const credits = Effect.gen(function* () {
    const ids = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const found: Array<StudioPackCredit> = [];
    for (const id of ids.toSorted()) {
      if (!SEGMENT.test(id)) continue;
      const versions = yield* fs
        .readDirectory(path.join(root, id))
        .pipe(Effect.orElseSucceed(() => []));
      for (const version of versions) {
        if (version.startsWith(".")) continue;
        const entry = yield* readManifest(path.join(root, id, version));
        if (entry === undefined || entry.id !== id) continue;
        found.push({
          id: entry.id,
          name: entry.name,
          version: entry.version,
          licence: entry.licence,
          licenceUrl: entry.licenceUrl,
          attribution: entry.attribution,
          sourceUrl: entry.sourceUrl,
        });
      }
    }
    return found;
  });

  return StudioPacks.of({ list, ensure, resolveFile, credits });
});

export const layer = Layer.effect(StudioPacks, make);

/** The URL path the window fetches an installed pack's asset from. */
export const studioPackAssetPath = (entry: StudioPackEntry) =>
  `${studioPackBasePath(entry)}${encodeURIComponent(entry.asset)}`;
