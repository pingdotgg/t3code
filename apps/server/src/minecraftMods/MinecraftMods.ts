import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import {
  type InstalledMinecraftMod,
  type MinecraftModFolder,
  minecraftModFolderLabel,
  type MinecraftModInstallInput,
  type MinecraftModInstallResult,
  MinecraftModLoader,
  type MinecraftModRemoveInput,
  MinecraftModsError,
  type MinecraftModsListResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- streaming hashes are missing from Effect's API.
import * as NodeCrypto from "node:crypto";

import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { openZipArchive } from "../zipArchive.ts";
import {
  MOD_METADATA_FILES,
  type ModMetadata,
  type ModMetadataFile,
  parseModMetadata,
} from "./modMetadata.ts";
import { type ModSource, parseModSource } from "./modSource.ts";

const MAX_MOD_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_RELEASE_FILES = 60;

/** Modrinth ids of mods Lunar's own Fabric profiles already include. */
const BUNDLED_PROJECTS = { fabricApi: "P7dR8mSH", sodium: "AANobbMI", iris: "YL57xq9U" } as const;
const isBundledProject = (id: string) => Object.values<string>(BUNDLED_PROJECTS).includes(id);
const isProvidedModId = (id: string) =>
  /^(?:minecraft|java|fabricloader|fabric|forge|neoforge|sodium|iris)$/.test(id) ||
  (id.startsWith("fabric-") && !id.startsWith("fabric-language-"));

interface LunarFolder extends Omit<MinecraftModFolder, "mods"> {
  readonly path: string;
}

/** A jar on disk and what it says about itself for one loader. */
interface ModJar {
  readonly file: string;
  readonly metadata: ModMetadata;
}

interface InstallPlan {
  readonly folder: LunarFolder;
  readonly mods: ReadonlyArray<ModJar>;
  /** Mods these need. One already in the folder is left as it is. */
  readonly dependencies: ReadonlyArray<ModJar>;
}

interface InstalledFile extends InstalledMinecraftMod {
  readonly path: string;
  readonly id: string | null;
  readonly enabled: boolean;
}

export class MinecraftMods extends Context.Service<
  MinecraftMods,
  {
    readonly list: Effect.Effect<MinecraftModsListResult, MinecraftModsError>;
    readonly install: (
      input: MinecraftModInstallInput,
    ) => Effect.Effect<MinecraftModInstallResult, MinecraftModsError>;
    readonly remove: (input: MinecraftModRemoveInput) => Effect.Effect<void, MinecraftModsError>;
  }
>()("t3/minecraftMods/MinecraftMods") {}

const ModrinthVersion = Schema.Struct({
  version_type: Schema.String,
  date_published: Schema.String,
  game_versions: Schema.Array(Schema.String),
  loaders: Schema.Array(Schema.String),
  files: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      primary: Schema.Boolean,
      hashes: Schema.Struct({ sha512: Schema.String }),
    }),
  ),
  dependencies: Schema.Array(
    Schema.Struct({
      project_id: Schema.NullOr(Schema.String),
      dependency_type: Schema.String,
    }),
  ),
});
const decodeModrinthVersion = HttpClientResponse.schemaBodyJson(ModrinthVersion);
const decodeModrinthVersions = HttpClientResponse.schemaBodyJson(Schema.Array(ModrinthVersion));
const decodeGitHubRelease = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    assets: Schema.Array(
      Schema.Struct({ name: Schema.String, browser_download_url: Schema.String }),
    ),
  }),
);
const decodeProfile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String })),
);
const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const isMinecraftModsError = Schema.is(MinecraftModsError);
const isLoader = Schema.is(MinecraftModLoader);

const isModJar = (name: string) =>
  name.endsWith(".jar") && !/-(?:sources|javadoc|dev|dev-shadow)\.jar$/.test(name);
const fileSafe = (value: string) => value.replace(/[^\w.+-]/g, "-");
const folderLabels = (folders: ReadonlyArray<LunarFolder>) => [
  ...new Set(folders.map(minecraftModFolderLabel)),
];

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  // Lunar's launcher reads the same override.
  const lunarDirectory = environment.LUNAR_CLIENT_DIRECTORY ?? path.join(home, ".lunarclient");
  const changing = yield* Semaphore.make(1);

  const failIo = (cause: PlatformError.PlatformError) => {
    const tag = cause.reason._tag;
    // Windows locks the jars of a running game.
    const inUse = tag === "Busy" || (platform === "win32" && tag === "PermissionDenied");
    return new MinecraftModsError({ reason: inUse ? "in-use" : "io", cause });
  };
  const names = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []));

  const readMetadata = Effect.fn("MinecraftMods.readMetadata")(function* (file: string) {
    const notAMod = (_detail: string, cause: unknown) =>
      new MinecraftModsError({ reason: "not-a-mod", cause });
    const archive = yield* openZipArchive(file, notAMod);
    const found: Partial<Record<ModMetadataFile, string>> = {};
    for (;;) {
      const entry = yield* archive.next;
      if (entry === null) break;
      const name = MOD_METADATA_FILES.find((candidate) => candidate === entry.fileName);
      if (name === undefined || entry.uncompressedSize > MAX_METADATA_BYTES) continue;
      const readable = yield* archive.streamEntry(entry);
      found[name] = yield* EffectNodeStream.fromReadable<Uint8Array, MinecraftModsError>({
        evaluate: () => readable,
        onError: (cause) => notAMod("", cause),
      }).pipe(Stream.decodeText, Stream.mkString);
    }
    return parseModMetadata(found);
  }, Effect.scoped);

  const findFolders = Effect.fn("MinecraftMods.findFolders")(function* () {
    if (!(yield* fs.exists(lunarDirectory).pipe(Effect.mapError(failIo)))) {
      return yield* new MinecraftModsError({ reason: "lunar-missing" });
    }
    const root = path.join(lunarDirectory, "profiles");
    const folders: LunarFolder[] = [];
    // Untraced here and below: these run once per folder or jar, inside a traced operation.
    const collect = Effect.fnUntraced(function* (
      profile: ReadonlyArray<string>,
      version: ReadonlyArray<string> = [],
    ) {
      const segments = [...profile, ...version, "mods"];
      const matches = (yield* names(path.join(root, ...segments))).flatMap((name) => {
        const [, loader, minecraftVersion] = /^([a-z]+)-(\d.*)$/.exec(name) ?? [];
        return isLoader(loader) && minecraftVersion !== undefined
          ? [{ name, loader, minecraftVersion }]
          : [];
      });
      if (matches.length === 0) return;
      const label = yield* fs.readFileString(path.join(root, ...profile, "profile.json")).pipe(
        Effect.map((text) => Option.getOrNull(decodeProfile(text))?.name),
        Effect.orElseSucceed(() => undefined),
      );
      const type = profile.length > 1 && profile[0] !== "lunar" ? ` (${profile[0]})` : "";
      for (const { name, loader, minecraftVersion } of matches) {
        folders.push({
          id: [...segments, name].join("/"),
          path: path.join(root, ...segments, name),
          profile: `${label ?? profile.at(-1)!}${type}`,
          loader,
          minecraftVersion,
        });
      }
    });
    // Lunar uses profiles/<type>/<name>/mods, with versions/<version> between them for
    // Modrinth and CurseForge packs. Some installs have no <type> level.
    for (const top of yield* names(root)) {
      yield* collect([top]);
      for (const name of yield* names(path.join(root, top))) {
        yield* collect([top, name]);
        for (const version of yield* names(path.join(root, top, name, "versions"))) {
          yield* collect([top, name], ["versions", version]);
        }
      }
    }
    return folders.toSorted(
      (left, right) =>
        compareSemverVersions(right.minecraftVersion, left.minecraftVersion) ||
        left.id.localeCompare(right.id),
    );
  });

  const readFolder = Effect.fn("MinecraftMods.readFolder")(function* (folder: LunarFolder) {
    const jars = (yield* names(folder.path)).filter((name) => /\.jar(?:\.disabled)?$/.test(name));
    return yield* Effect.forEach(
      jars.toSorted(),
      Effect.fnUntraced(function* (fileName) {
        const file = path.join(folder.path, fileName);
        const metadata = yield* readMetadata(file).pipe(
          Effect.orElseSucceed((): ReadonlyArray<ModMetadata> => []),
        );
        const own = metadata.find((entry) => entry.loader === folder.loader) ?? metadata[0];
        return {
          fileName,
          path: file,
          id: own?.id ?? null,
          name: own?.name ?? fileName,
          version: own?.version ?? null,
          enabled: fileName.endsWith(".jar"),
        } satisfies InstalledFile;
      }),
      { concurrency: 8 },
    );
  });

  const list = Effect.gen(function* () {
    const folders = yield* findFolders();
    return {
      lunarInstalled: true,
      folders: yield* Effect.forEach(
        folders,
        Effect.fnUntraced(function* (folder) {
          const files = yield* readFolder(folder);
          return {
            id: folder.id,
            profile: folder.profile,
            loader: folder.loader,
            minecraftVersion: folder.minecraftVersion,
            mods: files
              .filter((file) => file.enabled)
              .map(({ fileName, name, version }) => ({ fileName, name, version })),
          };
        }),
      ),
    };
  }).pipe(
    Effect.catchIf(
      (error) => error.reason === "lunar-missing",
      () => Effect.succeed({ lunarInstalled: false, folders: [] }),
    ),
    Effect.withSpan("MinecraftMods.list"),
  );

  const request = Effect.fn("MinecraftMods.request")(function* (url: string) {
    const response = yield* http
      .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("User-Agent", "t3code")))
      .pipe(
        Effect.mapError((cause) => new MinecraftModsError({ reason: "download-failed", cause })),
      );
    if (response.status === 404) return yield* new MinecraftModsError({ reason: "not-found" });
    return yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.mapError((cause) => new MinecraftModsError({ reason: "download-failed", cause })),
    );
  });
  const readJson = <A, E, R>(
    url: string,
    decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E, R>,
  ) =>
    request(url).pipe(
      Effect.flatMap(decode),
      Effect.timeout("20 seconds"),
      Effect.mapError((cause) =>
        isMinecraftModsError(cause)
          ? cause
          : new MinecraftModsError({ reason: "download-failed", cause }),
      ),
    );

  /** Finds the jars for one install, keeping downloads in a folder that goes away with the scope. */
  const makePlanner = Effect.fn("MinecraftMods.makePlanner")(function* () {
    const staging = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-minecraft-mods-" })
      .pipe(Effect.mapError(failIo));
    const downloads = new Map<string, string>();

    const download = Effect.fn("MinecraftMods.download")(function* (url: string, sha512?: string) {
      const done = downloads.get(url);
      if (done !== undefined) return done;
      const file = path.join(staging, `${downloads.size}.jar`);
      downloads.set(url, file);
      const hash = NodeCrypto.createHash("sha512");
      let bytes = 0;
      yield* request(url).pipe(
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.tap((chunk) => {
              bytes += chunk.byteLength;
              hash.update(chunk);
              return bytes > MAX_MOD_BYTES
                ? Effect.fail(new MinecraftModsError({ reason: "too-large" }))
                : Effect.void;
            }),
            Stream.run(fs.sink(file, { flag: "wx", mode: 0o600 })),
          ),
        ),
        Effect.timeout("5 minutes"),
        Effect.mapError((cause) =>
          isMinecraftModsError(cause)
            ? cause
            : new MinecraftModsError({ reason: "download-failed", cause }),
        ),
      );
      if (sha512 !== undefined && hash.digest("hex") !== sha512.toLowerCase()) {
        return yield* new MinecraftModsError({ reason: "download-failed" });
      }
      return file;
    });

    /** The project's newest jar for `folder`, or null when it has none. */
    const latestFromModrinth = Effect.fn("MinecraftMods.latestFromModrinth")(function* (
      project: string,
      version: string | null,
      folder: LunarFolder,
    ) {
      const base = `https://api.modrinth.com/v2/project/${encodeURIComponent(project)}/version`;
      const query = new URLSearchParams({
        loaders: encodeStrings([folder.loader]),
        game_versions: encodeStrings([folder.minecraftVersion]),
      });
      const versions =
        version === null
          ? yield* readJson(`${base}?${query.toString()}`, decodeModrinthVersions)
          : [yield* readJson(`${base}/${encodeURIComponent(version)}`, decodeModrinthVersion)];
      const usable = versions
        .filter(
          (entry) =>
            entry.loaders.includes(folder.loader) &&
            entry.game_versions.includes(folder.minecraftVersion),
        )
        .toSorted((left, right) => right.date_published.localeCompare(left.date_published));
      const chosen = usable.find((entry) => entry.version_type === "release") ?? usable[0];
      const jar = chosen?.files.find((file) => file.primary) ?? chosen?.files[0];
      if (chosen === undefined || jar === undefined) return null;
      const file = yield* download(jar.url, jar.hashes.sha512);
      const metadata = (yield* readMetadata(file)).find((entry) => entry.loader === folder.loader);
      if (metadata === undefined) return yield* new MinecraftModsError({ reason: "not-a-mod" });
      return {
        jar: { file, metadata } satisfies ModJar,
        needs: chosen.dependencies.flatMap(({ project_id: id, dependency_type: type }) =>
          type === "required" && id !== null && !isBundledProject(id) ? [id] : [],
        ),
      };
    });

    const planFromModrinth = Effect.fn("MinecraftMods.planFromModrinth")(function* (
      project: string,
      version: string | null,
      folder: LunarFolder,
    ) {
      const main = yield* latestFromModrinth(project, version, folder);
      const dependencies: ModJar[] = [];
      const queue = [...(main?.needs ?? [])];
      const seen = new Set<string>();
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (seen.has(id)) continue;
        seen.add(id);
        const found = yield* latestFromModrinth(id, null, folder);
        if (found === null) continue;
        dependencies.push(found.jar);
        queue.push(...found.needs);
      }
      return { folder, mods: main === null ? [] : [main.jar], dependencies } satisfies InstallPlan;
    });

    const readJars = Effect.fn("MinecraftMods.readJars")(function* (files: ReadonlyArray<string>) {
      const jars = (yield* Effect.forEach(
        files,
        (file) =>
          readMetadata(file).pipe(
            Effect.map((entries) => entries.map((metadata): ModJar => ({ file, metadata }))),
          ),
        { concurrency: 4 },
      )).flat();
      if (jars.length === 0) return yield* new MinecraftModsError({ reason: "not-a-mod" });
      return jars;
    });

    const jarsAt = Effect.fn("MinecraftMods.jarsAt")(function* (input: string) {
      const target = path.resolve(input.replace(/^~(?=$|[/\\])/, () => home));
      const info = yield* fs
        .stat(target)
        .pipe(Effect.mapError((cause) => new MinecraftModsError({ reason: "not-found", cause })));
      if (info.type !== "Directory") return [target];
      // A mod project keeps what it built one level down.
      for (const directory of [
        target,
        path.join(target, "dist"),
        path.join(target, "build/libs"),
      ]) {
        const jars = (yield* names(directory)).filter(isModJar);
        if (jars.length > 0) return jars.map((name) => path.join(directory, name));
      }
      return yield* new MinecraftModsError({ reason: "not-found" });
    });

    const filesFor = Effect.fn("MinecraftMods.filesFor")(function* (
      source: Exclude<ModSource, { readonly kind: "modrinth" }>,
    ) {
      switch (source.kind) {
        case "path":
          return yield* jarsAt(source.path);
        case "download":
          return [yield* download(source.url)];
        case "github": {
          const release = yield* readJson(
            `https://api.github.com/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/releases/${
              source.tag === null ? "latest" : `tags/${encodeURIComponent(source.tag)}`
            }`,
            decodeGitHubRelease,
          );
          const assets = release.assets.filter((asset) => isModJar(asset.name));
          if (assets.length === 0) return yield* new MinecraftModsError({ reason: "not-found" });
          return yield* Effect.forEach(
            assets.slice(0, MAX_RELEASE_FILES),
            (asset) => download(asset.browser_download_url),
            { concurrency: 4 },
          );
        }
      }
    });

    const planFromFiles = Effect.fn("MinecraftMods.planFromFiles")(function* (
      files: ReadonlyArray<string>,
      targets: ReadonlyArray<LunarFolder>,
    ) {
      const jars = (yield* readJars(files)).toSorted((left, right) =>
        compareSemverVersions(right.metadata.version ?? "0", left.metadata.version ?? "0"),
      );
      const plan = (accept: (metadata: ModMetadata, folder: LunarFolder) => boolean) =>
        targets.flatMap((folder): InstallPlan[] => {
          const newest = new Map<string, ModJar>();
          for (const jar of jars) {
            const { id, loader } = jar.metadata;
            if (loader === folder.loader && !newest.has(id) && accept(jar.metadata, folder)) {
              newest.set(id, jar);
            }
          }
          return newest.size === 0
            ? []
            : [{ folder, mods: [...newest.values()], dependencies: [] }];
        });
      const fits = plan(
        (metadata, folder) => metadata.supportsMinecraft?.(folder.minecraftVersion) === true,
      );
      if (fits.length > 0) return fits;
      const undeclared = plan((metadata) => metadata.supportsMinecraft === null);
      if (undeclared.length > 1) {
        return yield* new MinecraftModsError({
          reason: "choose-folder",
          available: folderLabels(undeclared.map(({ folder }) => folder)),
        });
      }
      return undeclared;
    });

    const plan = Effect.fn("MinecraftMods.plan")(function* (
      mod: MinecraftModInstallInput["mod"],
      targets: ReadonlyArray<LunarFolder>,
    ) {
      if ("attachmentId" in mod) {
        const file = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: mod.attachmentId,
        });
        if (file === null) return yield* new MinecraftModsError({ reason: "not-found" });
        return yield* planFromFiles([file], targets);
      }
      const source = parseModSource(mod.source);
      if (source === null) return yield* new MinecraftModsError({ reason: "unsupported-source" });
      if (source === "curseforge") return yield* new MinecraftModsError({ reason: "curseforge" });
      if (source.kind !== "modrinth") return yield* planFromFiles(yield* filesFor(source), targets);
      return (yield* Effect.forEach(targets, (folder) =>
        planFromModrinth(source.project, source.version, folder),
      )).filter((entry) => entry.mods.length > 0);
    });

    /** Lunar's own profiles include Fabric API. Its vanilla ones do not promise it. */
    const withFabricApi = Effect.fn("MinecraftMods.withFabricApi")(function* (entry: InstallPlan) {
      const needsIt = [...entry.mods, ...entry.dependencies].some(({ metadata }) =>
        metadata.requires.some((id) => id === "fabric-api" || id === "fabric"),
      );
      if (!needsIt || !entry.folder.id.startsWith("vanilla/")) return entry;
      const api = yield* latestFromModrinth(BUNDLED_PROJECTS.fabricApi, null, entry.folder);
      return api === null ? entry : { ...entry, dependencies: [...entry.dependencies, api.jar] };
    });

    return (mod: MinecraftModInstallInput["mod"], targets: ReadonlyArray<LunarFolder>) =>
      plan(mod, targets).pipe(Effect.flatMap(Effect.forEach((entry) => withFabricApi(entry))));
  });

  const place = Effect.fn("MinecraftMods.place")(function* (
    mod: ModJar,
    folder: LunarFolder,
    previous: ReadonlyArray<InstalledFile>,
  ) {
    const { id, version } = mod.metadata;
    const fileName = fileSafe(version === null ? `${id}.jar` : `${id}-${version}.jar`);
    const staged = path.join(folder.path, `.${fileName}.t3-part`);
    yield* Effect.gen(function* () {
      yield* fs.copyFile(mod.file, staged);
      // Two versions of one mod stop the game from starting.
      yield* Effect.forEach(previous, (file) => fs.remove(file.path), { discard: true });
      yield* fs.rename(staged, path.join(folder.path, fileName));
    }).pipe(
      Effect.mapError(failIo),
      Effect.ensuring(fs.remove(staged, { force: true }).pipe(Effect.ignore)),
    );
  });

  const install = Effect.fn("MinecraftMods.install")(
    function* (input: MinecraftModInstallInput) {
      const folders = yield* findFolders();
      if (folders.length === 0) {
        return yield* new MinecraftModsError({ reason: "lunar-not-set-up" });
      }
      const targets =
        input.folderId === undefined
          ? folders
          : folders.filter((folder) => folder.id === input.folderId);
      if (targets.length === 0) return yield* new MinecraftModsError({ reason: "folder-missing" });
      // Everything is downloaded and checked before the first change in Lunar.
      const makePlans = yield* makePlanner();
      const plans = yield* makePlans(input.mod, targets);
      if (plans.length === 0) {
        return yield* new MinecraftModsError({
          reason: "no-matching-version",
          available: folderLabels(targets),
        });
      }
      const installed: Array<MinecraftModInstallResult["installed"][number]> = [];
      const missing = new Set<string>();
      for (const { folder, mods, dependencies } of plans) {
        const before = yield* readFolder(folder);
        const present = new Set(before.flatMap((file) => (file.enabled ? [file.id] : [])));
        const added = [
          ...mods,
          ...dependencies.filter((dependency) => !present.has(dependency.metadata.id)),
        ];
        for (const mod of added) {
          yield* place(
            mod,
            folder,
            before.filter((file) => file.enabled && file.id === mod.metadata.id),
          );
          present.add(mod.metadata.id);
          installed.push({
            name: mod.metadata.name,
            version: mod.metadata.version,
            profile: folder.profile,
            loader: folder.loader,
            minecraftVersion: folder.minecraftVersion,
          });
        }
        for (const { metadata } of added) {
          if (metadata.bundlesMods) continue;
          for (const id of metadata.requires) {
            if (!isProvidedModId(id) && !present.has(id)) missing.add(id);
          }
        }
      }
      return { installed, mayAlsoNeed: [...missing] };
    },
    (effect, input) =>
      effect.pipe(
        Effect.scoped,
        Effect.ensuring(
          "attachmentId" in input.mod
            ? deletePendingAttachment(input.mod.attachmentId).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(ServerConfig.ServerConfig, config),
              )
            : Effect.void,
        ),
        changing.withPermits(1),
      ),
  );

  const remove = Effect.fn("MinecraftMods.remove")(function* (input: MinecraftModRemoveInput) {
    const folder = (yield* findFolders()).find((candidate) => candidate.id === input.folderId);
    const listed = folder === undefined ? [] : yield* names(folder.path);
    if (
      folder === undefined ||
      !input.fileName.endsWith(".jar") ||
      !listed.includes(input.fileName)
    ) {
      return yield* new MinecraftModsError({ reason: "folder-missing" });
    }
    yield* fs.remove(path.join(folder.path, input.fileName)).pipe(Effect.mapError(failIo));
  }, changing.withPermits(1));

  return MinecraftMods.of({ list, install, remove });
});

export const layer = Layer.effect(MinecraftMods, make);
