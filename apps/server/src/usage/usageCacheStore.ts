import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const MIN_ARCHIVE_ROWS = 8192;
const STALE_ARCHIVE_MS = 60 * 60 * 1000;
const MAX_ARCHIVE_ROTATION_ATTEMPTS = 4;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHeader = Schema.decodeUnknownEffect(
  Schema.Struct({
    archive: Schema.optional(
      Schema.Struct({
        id: Schema.String.check(Schema.isUUID(4)),
        order: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNotFound = (error: unknown): error is PlatformError.PlatformError =>
  PlatformError.isPlatformError(error) && error.reason._tag === "NotFound";

const isTransientReadError = (error: unknown): error is PlatformError.PlatformError =>
  PlatformError.isPlatformError(error) && error.reason._tag !== "NotFound";

export function makeUsageCacheStore<Entry>(options: {
  readonly filePath: string;
  readonly collection: "files" | "databases";
  readonly rows: (entry: Entry) => number;
  readonly encode: (entries: Map<string, Entry>, extra: object) => string | Iterable<string>;
  readonly decode: (document: unknown) => Map<string, Entry>;
  readonly validateDocument?: (document: unknown) => boolean;
}) {
  const { filePath, collection, encode, decode } = options;
  const archivePath = (id: string) => `${filePath}.${id}`;
  let archive: { id: string; entries: Map<string, Entry> } | undefined;
  let diskArchiveId: string | undefined;
  let blockedReadError: PlatformError.PlatformError | undefined;
  let staleArchivesPruned = false;

  const isValidPartDocument = (document: unknown): document is Record<string, unknown> =>
    isRecord(document) &&
    isRecord(Reflect.get(document, collection)) &&
    (options.validateDocument ? options.validateDocument(document) : true);

  const readPart = Effect.fn("UsageCache.readPart")(function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const document = yield* decodeDocument(yield* fs.readFileString(path));
    const validEnvelope = isValidPartDocument(document);
    const saved = validEnvelope
      ? (Reflect.get(document, collection) as Record<string, unknown>)
      : null;
    const keys = saved ? Object.keys(saved) : [];
    const entries = validEnvelope ? decode(document) : new Map<string, Entry>();
    return {
      document,
      entries,
      keys,
      validEnvelope,
      complete: validEnvelope && keys.length === entries.size,
    };
  });

  const readManifestArchiveId = Effect.fn("UsageCache.readManifestArchiveId")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const rawResult = yield* Effect.result(fs.readFileString(filePath));
    if (Result.isFailure(rawResult)) {
      return isTransientReadError(rawResult.failure)
        ? { transient: true as const, error: rawResult.failure }
        : {};
    }
    const parsed = yield* Effect.result(
      decodeDocument(rawResult.success).pipe(Effect.flatMap(decodeHeader)),
    );
    return Result.isSuccess(parsed) ? { id: parsed.success.archive?.id } : {};
  });

  const read = Effect.gen(function* () {
    for (let attempt = 0; attempt < MAX_ARCHIVE_ROTATION_ATTEMPTS; attempt += 1) {
      const currentResult = yield* Effect.result(readPart(filePath));
      if (Result.isFailure(currentResult)) {
        const error = currentResult.failure;
        if (isNotFound(error) && attempt === 0) continue;
        archive = undefined;
        blockedReadError = isTransientReadError(error) ? error : undefined;
        return yield* error;
      }
      const current = currentResult.success;
      const headerResult = yield* Effect.result(decodeHeader(current.document));
      if (Result.isFailure(headerResult)) {
        archive = undefined;
        blockedReadError = undefined;
        return yield* headerResult.failure;
      }
      const header = headerResult.success;
      if (!header.archive) {
        archive = undefined;
        diskArchiveId = undefined;
        blockedReadError = undefined;
        return {
          document: current.document,
          entries: current.entries,
          complete: current.complete,
          validEnvelope: current.validEnvelope,
          blocked: false,
        };
      }
      const { id, order } = header.archive;
      if (!current.validEnvelope) {
        // Missing or malformed delta collection: do not resurrect superseded archive entries.
        archive = undefined;
        diskArchiveId = id;
        blockedReadError = undefined;
        return {
          document: current.document,
          entries: new Map<string, Entry>(),
          complete: false,
          validEnvelope: false,
          blocked: false,
        };
      }
      const baseResult = yield* Effect.result(readPart(archivePath(id)));
      if (Result.isFailure(baseResult)) {
        const error = baseResult.failure;
        if (isNotFound(error)) {
          // Confirm absence against a stable manifest; if a concurrent writer rotated the archive
          // to a different ID, retry and refuse destructive writes if contention persists.
          const latestManifest = yield* readManifestArchiveId();
          if ("transient" in latestManifest) {
            archive = undefined;
            blockedReadError = latestManifest.error;
            diskArchiveId = undefined;
            return {
              document: current.document,
              entries: new Map(current.entries),
              complete: false,
              validEnvelope: true,
              blocked: true,
            };
          }
          if (latestManifest.id !== id) {
            if (attempt < MAX_ARCHIVE_ROTATION_ATTEMPTS - 1) continue;
            archive = undefined;
            blockedReadError = error;
            diskArchiveId = undefined;
            return {
              document: current.document,
              entries: new Map(current.entries),
              complete: false,
              validEnvelope: true,
              blocked: true,
            };
          }
          archive = undefined;
          blockedReadError = undefined;
          diskArchiveId = id;
          return {
            document: current.document,
            entries: new Map(current.entries),
            complete: false,
            validEnvelope: true,
            blocked: false,
          };
        }
        archive = undefined;
        if (isTransientReadError(error)) {
          // Keep the archive untouched on disk and block destructive writes until a healthy read recovers.
          blockedReadError = error;
          diskArchiveId = undefined;
        } else {
          // Confirmed unparseable archive: salvage delta entries and allow replacement on next write.
          blockedReadError = undefined;
          diskArchiveId = id;
        }
        return {
          document: current.document,
          entries: new Map(current.entries),
          complete: false,
          validEnvelope: true,
          blocked: blockedReadError !== undefined,
        };
      }
      const base = baseResult.success;
      blockedReadError = undefined;
      diskArchiveId = id;
      if (
        !base.validEnvelope ||
        base.entries.size === 0 ||
        (isRecord(base.document) && "archive" in base.document)
      ) {
        // Malformed, empty, or nested-manifest archive base cannot satisfy completeness or be reused.
        archive = undefined;
        return {
          document: current.document,
          entries: new Map(current.entries),
          complete: false,
          validEnvelope: true,
          blocked: false,
        };
      }
      const entries = new Map(base.entries);
      for (const key of current.keys) {
        if (!current.entries.has(key)) entries.delete(key);
      }
      for (const [key, entry] of current.entries) entries.set(key, entry);
      if (order) {
        for (const key of order) {
          const entry = entries.get(key);
          if (entry === undefined) continue;
          entries.delete(key);
          entries.set(key, entry);
        }
      }
      const complete = current.complete && base.complete;
      archive = complete ? { id, entries: base.entries } : undefined;
      return {
        document: current.document,
        entries,
        complete,
        validEnvelope: true,
        blocked: false,
      };
    }
    return yield* Effect.die("unreachable");
  });

  const isStaleArchiveDocument = Effect.fn("UsageCache.isStaleArchiveDocument")(function* (
    candidatePath: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(candidatePath);
    const document = yield* decodeDocument(raw);
    if (!isValidPartDocument(document) || "archive" in document) {
      return false;
    }
    const saved = Reflect.get(document, collection) as Record<string, unknown>;
    const keys = Object.keys(saved);
    if (keys.length === 0) return false;
    const entries = decode(document);
    return entries.size > 0 && entries.size === keys.length;
  });

  const pruneStaleArchives = Effect.fn("UsageCache.pruneStaleArchives")(
    function* (activeId: string | undefined) {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const manifest = yield* readManifestArchiveId();
      if ("transient" in manifest) return;
      const protectedIds = new Set<string>();
      if (activeId !== undefined) protectedIds.add(activeId);
      if (manifest.id !== undefined) protectedIds.add(manifest.id);

      const dir = pathService.dirname(filePath);
      const prefix = `${pathService.basename(filePath)}.`;
      const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_ARCHIVE_MS;
      const names = yield* fs.readDirectory(dir);
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const suffix = name.slice(prefix.length);
        if (!UUID_V4_RE.test(suffix) || protectedIds.has(suffix)) continue;
        const candidatePath = pathService.join(dir, name);
        yield* Effect.gen(function* () {
          const info = yield* fs.stat(candidatePath);
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          if (info.type !== "File" || mtimeMs === undefined || mtimeMs > staleBeforeMs) return;
          if (!(yield* isStaleArchiveDocument(candidatePath))) return;
          // Re-check mtime and manifest pointer after content verification to avoid racing a concurrent writer.
          const latestInfo = yield* fs.stat(candidatePath);
          const latestMtimeMs = Option.getOrUndefined(latestInfo.mtime)?.getTime();
          if (
            latestInfo.type !== "File" ||
            latestMtimeMs === undefined ||
            latestMtimeMs > staleBeforeMs
          ) {
            return;
          }
          const latestManifest = yield* readManifestArchiveId();
          if ("transient" in latestManifest || latestManifest.id === suffix) return;
          yield* fs.remove(candidatePath);
        }).pipe(Effect.ignore);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  const write = Effect.fn("UsageCache.write")(function* (
    snapshot: Map<string, Entry>,
    extra: object,
  ) {
    if (blockedReadError !== undefined) {
      return yield* blockedReadError;
    }
    const fs = yield* FileSystem.FileSystem;
    const previous = archive;
    const previousDiskId = previous?.id ?? diskArchiveId;
    const changes = new Map<string, Entry>();
    let totalRows = 0;
    let changedRows = 0;
    for (const [key, entry] of snapshot) {
      const rows = 1 + options.rows(entry);
      totalRows += rows;
      if (previous?.entries.get(key) !== entry) {
        changes.set(key, entry);
        changedRows += rows;
      }
    }

    let next: typeof archive;
    let contents = snapshot;
    let metadata = extra;
    if (snapshot.size > 1 && totalRows >= MIN_ARCHIVE_ROWS) {
      const id = SecureRandom.uuidV4Unsafe();
      const target = archivePath(id);
      if (
        previous &&
        changedRows * 8 < totalRows &&
        previous.entries.keys().every((key) => snapshot.has(key))
      ) {
        const previousPath = archivePath(previous.id);
        const nowMs = yield* Clock.currentTimeMillis;
        // Refresh the archive inode's mtime before linking so a newly created hardlink to an old
        // archive never appears stale to a concurrent pruner.
        const linked = yield* fs.stat(previousPath).pipe(
          Effect.flatMap((info) => {
            const touchSeconds =
              Math.max(nowMs, Option.getOrUndefined(info.mtime)?.getTime() ?? 0) / 1000;
            return fs.utimes(previousPath, touchSeconds, touchSeconds);
          }),
          Effect.andThen(fs.link(previousPath, target)),
          Effect.isSuccess,
        );
        if (linked) {
          next = { id, entries: previous.entries };
          contents = changes;
        }
      } else {
        yield* writeFileStringAtomically({ filePath: target, contents: encode(snapshot, {}) });
        next = { id, entries: snapshot };
        contents = new Map();
      }
      if (next) {
        const order = [...snapshot.keys()];
        const ordered = next.entries.keys().every((key, index) => order[index] === key);
        metadata = { ...extra, archive: ordered ? { id } : { id, order } };
      }
    }

    yield* writeFileStringAtomically({ filePath, contents: encode(contents, metadata) }).pipe(
      Effect.onError(() =>
        next ? fs.remove(archivePath(next.id)).pipe(Effect.ignore) : Effect.void,
      ),
    );
    archive = next;
    diskArchiveId = next?.id;
    if (previousDiskId && previousDiskId !== next?.id) {
      yield* fs.remove(archivePath(previousDiskId)).pipe(Effect.ignore);
    }
    if (!staleArchivesPruned) {
      staleArchivesPruned = true;
      yield* pruneStaleArchives(next?.id);
    }
  }, Effect.uninterruptible);

  return { read, write, isBlocked: () => blockedReadError !== undefined };
}
