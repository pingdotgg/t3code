// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import { UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { expandHomePath } from "../os-jank.ts";
import type { SpeechModel } from "./model.ts";

/** `filename` is the path inside the Hugging Face repository; `url` replaces that source. */
export type ModelFile = Pick<
  SpeechModel,
  "id" | "filename" | "revision" | "size" | "sha256" | "superseded"
> & {
  readonly url?: string;
};

class SpeechModelDownloadError extends Schema.TaggedError<SpeechModelDownloadError>()(
  "SpeechModelDownloadError",
  {
    modelId: Schema.String,
    reason: Schema.Literals(["status", "range", "size", "verification"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `Speech model download failed: ${this.reason}${this.status === undefined ? "" : ` ${this.status}`}.`;
  }
}

const isSpeechModelDownloadError = Schema.is(SpeechModelDownloadError);

// Node's fetch wraps TLS and socket error codes inside generic TypeErrors.
function nodeErrorCode(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /^[A-Z0-9_]{1,64}$/.test(current.code)
    ) {
      return current.code;
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
}

/**
 * Bounded user-facing detail for a model download failure. Keeps URLs, headers,
 * paths, and raw defect text out of HTTP error responses.
 */
export function describeSpeechModelDownloadFailure(error: unknown): string | undefined {
  if (isSpeechModelDownloadError(error)) {
    switch (error.reason) {
      case "status":
        return error.status === undefined
          ? "The model download server rejected the request."
          : `The model download server answered with HTTP ${error.status}.`;
      case "verification":
        return "The downloaded model failed integrity verification. Try downloading it again.";
      case "size":
      case "range":
        return "The model download returned unexpected data. Try downloading it again.";
    }
  }
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The model download server answered with HTTP ${reason.response.status}.`;
    }
    if (reason._tag === "TransportError") {
      const code = nodeErrorCode(reason.cause);
      if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
        return `The model download's TLS certificate is not trusted (${code}). If this environment uses a proxy or private CA, set NODE_USE_SYSTEM_CA=1 or add the CA to NODE_EXTRA_CA_CERTS and restart.`;
      }
      if (code !== undefined) return `Could not reach the model download server (${code}).`;
      return "Could not reach the model download server. Check this environment's connection and try again.";
    }
    if (reason._tag === "DecodeError") {
      const code = nodeErrorCode(reason.cause);
      return code === undefined
        ? "The model download connection was interrupted. Try downloading it again."
        : `The model download connection was interrupted (${code}). Try downloading it again.`;
    }
  }
  if (PlatformError.isPlatformError(error) && error.reason.module === "FileSystem") {
    const code = nodeErrorCode(error.reason.cause);
    if (code === "ENOSPC") return "Not enough disk space on this environment to save the model.";
    if (code === "EROFS") return "The model directory on this environment is read-only.";
    if (code === "EACCES" || code === "EPERM" || error.reason._tag === "PermissionDenied") {
      return "This environment does not have permission to write the model file.";
    }
  }
  return undefined;
}

type SpeechModelDownloadProgress = {
  readonly onProgress?: (downloaded: number) => void;
  readonly onVerificationStart?: () => void;
};

export class SpeechModelStore extends Context.Service<
  SpeechModelStore,
  {
    /** Cheap size check for status polls; never hashes the file. */
    readonly isReady: (model: ModelFile) => Effect.Effect<boolean>;
    /** The installed file once its SHA-256 has been verified, hashing it on first use. */
    readonly installedPath: (model: ModelFile) => Effect.Effect<string | undefined>;
    /** Links a copy the Hugging Face cache or Handy already holds; fetches only without one. */
    readonly download: (
      model: ModelFile,
      progress?: SpeechModelDownloadProgress,
    ) => Effect.Effect<
      string,
      SpeechModelDownloadError | PlatformError.PlatformError | HttpClientError.HttpClientError
    >;
    /**
     * Installs catalog files already on this machine as symlinks, never copies.
     * `source` is a file or a folder to search; returns the files it installed.
     */
    readonly link: (
      models: ReadonlyArray<ModelFile>,
      source: string,
    ) => Effect.Effect<ReadonlyArray<ModelFile>, PlatformError.PlatformError>;
    /** The outside file a linked model points at. */
    readonly linkedFrom: (model: ModelFile) => Effect.Effect<string | undefined>;
    /** Removes T3 Code's file or link; a linked file itself is left in place. */
    readonly remove: (model: ModelFile) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("t3/speech/SpeechModelStore") {}

const DOWNLOAD_ATTEMPTS = 3;
const PARTIAL_FILENAME =
  /\.(?:gguf|tar\.gz|zip)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/i;

const LINK_SEARCH_DEPTH = 5;
const LINK_SEARCH_ENTRIES = 5_000;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "speech", "models");
  // The server already owns this state directory; no download can be active before the store opens.
  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    if (PARTIAL_FILENAME.test(name)) {
      yield* fs.remove(path.join(directory, name), { force: true }).pipe(Effect.ignore);
    }
  }
  const modelPath = (model: ModelFile) => path.join(directory, path.basename(model.filename));
  const appDataDirectories =
    platform === "darwin"
      ? [path.join(home, "Library", "Application Support")]
      : platform === "win32"
        ? [path.join(home, "AppData", "Roaming")]
        : [path.join(home, ".local", "share"), path.join(home, ".config")];
  // Where the Hugging Face cache and Handy keep these same pinned files.
  const knownCopies = (model: ModelFile) => [
    path.join(
      home,
      ".cache",
      "huggingface",
      "hub",
      `models--${model.id.replace("/", "--")}`,
      "snapshots",
      model.revision,
      model.filename,
    ),
    ...appDataDirectories.map((appData) =>
      path.join(appData, "com.pais.handy", "models", path.basename(model.filename)),
    ),
  ];
  // Files whose digest failed, by identity, so status polls stop calling them ready.
  const corrupt = new Map<string, string>();

  // An installed file may be the current one or one an earlier catalog shipped; its size tells which.
  const fileVersion = (model: ModelFile, size: number) =>
    [model, ...(model.superseded ?? [])].find((version) => version.size === size);

  const identity = (model: ModelFile, info: FileSystem.File.Info) =>
    [
      fileVersion(model, Number(info.size))?.sha256,
      info.size,
      Option.getOrUndefined(info.mtime)?.getTime(),
      info.dev,
      Option.getOrUndefined(info.ino),
    ].join(":");

  const statFile = (file: string) => fs.stat(file).pipe(Effect.orElseSucceed(() => undefined));

  const expectedFile = (model: ModelFile, file: string) =>
    statFile(file).pipe(
      Effect.map((info) =>
        info?.type === "File" && fileVersion(model, Number(info.size)) ? info : undefined,
      ),
    );

  const digestMatches = Effect.fn("SpeechModelStore.digest")(
    function* (sha256: string, file: string) {
      const hash = NodeCrypto.createHash("sha256");
      yield* fs
        .stream(file)
        .pipe(Stream.runForEach((chunk) => Effect.sync(() => void hash.update(chunk))));
      return hash.digest("hex") === sha256;
    },
    Effect.orElseSucceed(() => false),
  );

  // A verified file is trusted while its size, mtime, device and inode are unchanged.
  const verifiedPath = Effect.fn("SpeechModelStore.verifiedPath")(function* (
    model: ModelFile,
    file: string,
    onVerificationStart?: () => void,
  ) {
    const info = yield* expectedFile(model, file);
    if (!info) return undefined;
    const marker = identity(model, info);
    if (corrupt.get(file) === marker) return undefined;
    const recorded = yield* fs
      .readFileString(`${file}.verified`)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (recorded === marker) return file;
    onVerificationStart?.();
    const valid = yield* digestMatches(fileVersion(model, Number(info.size))!.sha256, file);
    if (!valid) corrupt.set(file, marker);
    const current = yield* expectedFile(model, file);
    if (!valid || !current || identity(model, current) !== marker) return undefined;
    yield* fs.writeFileString(`${file}.verified`, marker, { mode: 0o600 }).pipe(Effect.ignore);
    return file;
  });

  const fetchInto = Effect.fn("SpeechModelStore.fetch")(function* (
    model: ModelFile,
    url: string,
    partialPath: string,
    offset: number,
    onProgress?: (downloaded: number) => void,
  ) {
    const request = HttpClientRequest.get(url).pipe(
      offset > 0 ? HttpClientRequest.setHeader("Range", `bytes=${offset}-`) : (r) => r,
    );
    const response = yield* http.execute(request);
    const resumed = offset > 0 && response.status === 206;
    if (!resumed && response.status !== 200)
      return yield* new SpeechModelDownloadError({
        modelId: model.id,
        reason: "status",
        status: response.status,
      });
    if (resumed) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers["content-range"] ?? "");
      if (
        !range ||
        Number(range[1]) !== offset ||
        Number(range[2]) !== model.size - 1 ||
        Number(range[3]) !== model.size
      )
        return yield* new SpeechModelDownloadError({ modelId: model.id, reason: "range" });
    }
    const start = resumed ? offset : 0;
    const contentLength = response.headers["content-length"];
    if (
      contentLength !== undefined &&
      Number.isFinite(Number(contentLength)) &&
      Number(contentLength) !== model.size - start
    )
      return yield* new SpeechModelDownloadError({ modelId: model.id, reason: "size" });
    let downloaded = start;
    onProgress?.(downloaded);
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        downloaded += chunk.byteLength;
        if (downloaded > model.size)
          return Effect.fail(new SpeechModelDownloadError({ modelId: model.id, reason: "size" }));
        onProgress?.(downloaded);
        return Effect.void;
      }),
      Stream.run(fs.sink(partialPath, { flag: resumed ? "a" : "w", mode: 0o600 })),
    );
    return downloaded;
  });

  const realPath = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));

  const filesUnder = Effect.fn("SpeechModelStore.filesUnder")(function* (source: string) {
    const files: Array<{ readonly file: string; readonly size: number }> = [];
    // The remaining depth each real folder was searched with; an alias with more depth looks again.
    const seenDirectories = new Map<string, number>();
    const pending = [{ entry: source, depth: LINK_SEARCH_DEPTH }];
    // Files directly in a folder are checked before its subfolders, on an allowance of their own so
    // a folder with many files leaves the walk its full budget.
    let directChecks = LINK_SEARCH_ENTRIES;
    for (let visited = 0; pending.length > 0 && visited < LINK_SEARCH_ENTRIES; visited += 1) {
      const { entry, depth } = pending.pop()!;
      const info = yield* statFile(entry);
      if (info?.type === "File") files.push({ file: entry, size: Number(info.size) });
      if (info?.type !== "Directory" || depth === 0) continue;
      const canonical = (yield* realPath(entry)) ?? entry;
      if ((seenDirectories.get(canonical) ?? -1) >= depth) continue;
      seenDirectories.set(canonical, depth);
      for (const name of yield* fs.readDirectory(entry).pipe(Effect.orElseSucceed(() => []))) {
        const child = path.join(entry, name);
        const direct = directChecks > 0 ? yield* statFile(child) : undefined;
        directChecks -= 1;
        if (direct?.type === "File") files.push({ file: child, size: Number(direct.size) });
        else pending.push({ entry: child, depth: depth - 1 });
      }
    }
    return files;
  });

  const link: SpeechModelStore["Service"]["link"] = Effect.fn("SpeechModelStore.link")(
    function* (models, source) {
      const resolve = (input: string) =>
        expandHomePath(input).pipe(
          Effect.map((expanded) => path.resolve(expanded)),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      const literal = yield* resolve(source);
      // A pasted path often carries stray edge whitespace; a name that really has it wins.
      const root =
        (yield* statFile(literal)) || source.trim() === source
          ? literal
          : yield* resolve(source.trim());
      yield* fs.makeDirectory(directory, { recursive: true });
      // By file, since several files can come from one repository.
      const linked = new Set<ModelFile>();
      for (const { file, size } of yield* filesUnder(root)) {
        for (const model of models) {
          if (model.size !== size || linked.has(model)) continue;
          const finalPath = modelPath(model);
          // Pointing at T3 Code's own model folder must not replace a file with a link to itself.
          if ((yield* realPath(file)) === (yield* realPath(finalPath))) continue;
          if (yield* verifiedPath(model, finalPath)) continue;
          const hashed = yield* expectedFile(model, file);
          if (!hashed || !(yield* digestMatches(model.sha256, file))) continue;
          // Staged then renamed, so a failed link never removes the file already installed.
          const staged = `${finalPath}.${yield* random.uuidV4()}.part`;
          // Windows grants symlinks only to privileged accounts; a hard link also shares the bytes.
          const hardLinked = yield* fs.symlink(file, staged).pipe(
            Effect.as(false),
            Effect.catch(() => fs.link(file, staged).pipe(Effect.as(true))),
          );
          const current = yield* expectedFile(model, staged);
          const marker = identity(model, hashed);
          if (!current || identity(model, current) !== marker) {
            yield* fs.remove(staged, { force: true });
            continue;
          }
          yield* fs.rename(staged, finalPath);
          // A hard link cannot be read back, so its origin is recorded beside it.
          yield* (
            hardLinked
              ? fs.writeFileString(`${finalPath}.source`, file, { mode: 0o600 })
              : fs.remove(`${finalPath}.source`, { force: true })
          ).pipe(Effect.ignore);
          yield* fs
            .writeFileString(`${finalPath}.verified`, marker, { mode: 0o600 })
            .pipe(Effect.ignore);
          linked.add(model);
        }
      }
      return [...linked];
    },
  );

  const download: SpeechModelStore["Service"]["download"] = Effect.fn("SpeechModelStore.download")(
    function* (model, progress = {}) {
      yield* Effect.annotateCurrentSpan({ modelId: model.id });
      const finalPath = modelPath(model);
      yield* fs.makeDirectory(directory, { recursive: true });
      if (yield* verifiedPath(model, finalPath, progress.onVerificationStart)) return finalPath;
      for (const copy of knownCopies(model)) {
        const linked = yield* link([model], copy).pipe(Effect.orElseSucceed(() => []));
        if (linked.length > 0) return finalPath;
      }
      // A fixed name lets a later download, or one after a restart, resume the bytes received.
      const partialPath = `${finalPath}.part`;
      const url =
        model.url ??
        `https://huggingface.co/${model.id}/resolve/${model.revision}/${model.filename}`;
      return yield* Effect.gen(function* () {
        // Transport and disk failures resume from the partial file; a bad response does not.
        // Only attempts that receive nothing count against the budget.
        for (let failures = 0; ;) {
          const offset = Number((yield* statFile(partialPath))?.size ?? 0);
          if (offset === model.size) break;
          if (offset > model.size) {
            yield* fs.remove(partialPath, { force: true });
            continue;
          }
          const downloaded = yield* fetchInto(
            model,
            url,
            partialPath,
            offset,
            progress.onProgress,
          ).pipe(
            Effect.catchIf(
              (error) => error._tag !== "SpeechModelDownloadError",
              (error) => Effect.succeed(error),
            ),
          );
          if (downloaded === model.size) break;
          const received = Number((yield* statFile(partialPath))?.size ?? 0);
          failures = received > offset ? 0 : failures + 1;
          if (failures < DOWNLOAD_ATTEMPTS) continue;
          if (typeof downloaded === "number") break;
          return yield* downloaded;
        }
        progress.onVerificationStart?.();
        const complete = yield* expectedFile(model, partialPath);
        if (!complete || !(yield* digestMatches(model.sha256, partialPath)))
          return yield* new SpeechModelDownloadError({ modelId: model.id, reason: "verification" });
        yield* fs.rename(partialPath, finalPath);
        yield* fs.remove(`${finalPath}.source`, { force: true }).pipe(Effect.ignore);
        // Rename changes file metadata, so record the verified file's final identity.
        const info = yield* fs.stat(finalPath);
        yield* fs
          .writeFileString(`${finalPath}.verified`, identity(model, info), { mode: 0o600 })
          .pipe(Effect.ignore);
        return finalPath;
      }).pipe(
        // Bytes that do not match the catalog are discarded; an error status keeps them.
        Effect.tapError((error) =>
          error._tag === "SpeechModelDownloadError" && error.reason !== "status"
            ? fs.remove(partialPath, { force: true }).pipe(Effect.ignore)
            : Effect.void,
        ),
      );
    },
  );

  return SpeechModelStore.of({
    link,
    linkedFrom: Effect.fn("SpeechModelStore.linkedFrom")((model) =>
      fs.readLink(modelPath(model)).pipe(
        Effect.catch(() => fs.readFileString(`${modelPath(model)}.source`)),
        Effect.orElseSucceed(() => undefined),
      ),
    ),
    isReady: Effect.fn("SpeechModelStore.isReady")((model) =>
      expectedFile(model, modelPath(model)).pipe(
        Effect.map(
          (info) => info !== undefined && corrupt.get(modelPath(model)) !== identity(model, info),
        ),
      ),
    ),
    installedPath: Effect.fn("SpeechModelStore.installedPath")((model) =>
      verifiedPath(model, modelPath(model)),
    ),
    download,
    remove: Effect.fn("SpeechModelStore.remove")(function* (model) {
      const file = modelPath(model);
      yield* fs.remove(file, { force: true });
      yield* fs.remove(`${file}.verified`, { force: true });
      yield* fs.remove(`${file}.source`, { force: true });
      yield* fs.remove(`${file}.part`, { force: true });
    }),
  });
});

export const layer = Layer.effect(SpeechModelStore, make);
