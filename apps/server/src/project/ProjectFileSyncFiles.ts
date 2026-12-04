// @effect-diagnostics nodeBuiltinImport:off - File handles provide bounded binary reads and atomic replacement on both desktop platforms.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import {
  PROJECT_FILE_SYNC_MAX_FILE_BYTES,
  type ProjectFileSyncContent,
  type ProjectFileSyncChanges,
  type ProjectFileSyncCursor,
  type ProjectFileSyncWrite,
  type ProjectFileSyncWriteResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Semaphore from "effect/Semaphore";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import { portableSyncPath } from "./projectFileSyncPlan.ts";

export class FileSyncError extends Schema.TaggedError<FileSyncError>()("FileSyncError", {
  reason: Schema.Literals([
    "io",
    "unsafe-path",
    "too-large",
    "inventory",
    "ambiguous-project",
    "configuration",
    "changed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "unsafe-path":
        return "Sync stopped: a file path is unsafe, a symlink, or incompatible with Windows.";
      case "too-large":
        return "Sync stopped: a file exceeds the 16 MiB transfer limit.";
      case "inventory":
        return "Sync stopped: the repository file inventory is incomplete or contains case collisions.";
      case "ambiguous-project":
        return "Register exactly one copy of this repository on the linked machine.";
      case "configuration":
        return "Enable Linked environments and configure file sync on only one machine for this project.";
      case "changed":
        return "Files changed during sync. Sync will try again.";
      default:
        return "File sync could not read or update its files. Check access to the project folder.";
    }
  }
}

export class ProjectFileSyncFiles extends Context.Service<
  ProjectFileSyncFiles,
  {
    readonly changes: (
      root: string,
      cursor: ProjectFileSyncCursor | null,
    ) => Effect.Effect<ProjectFileSyncChanges, FileSyncError>;
    readonly read: (
      root: string,
      path: string,
    ) => Effect.Effect<ProjectFileSyncContent, FileSyncError>;
    readonly write: (
      root: string,
      file: ProjectFileSyncWrite,
    ) => Effect.Effect<ProjectFileSyncWriteResult, FileSyncError>;
  }
>()("t3/project/ProjectFileSyncFiles") {}

const hash = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const isFileSyncError = Schema.is(FileSyncError);
const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (isFileSyncError(cause) ? cause : new FileSyncError({ reason: "io", cause })),
  });

async function safePath(root: string, relative: string) {
  if (!portableSyncPath(relative)) throw new FileSyncError({ reason: "unsafe-path" });
  const realRoot = await NodeFSP.realpath(root);
  const parts = relative.split("/");
  let current = realRoot;
  for (const part of parts) {
    current = NodePath.join(current, part);
    const stat = await NodeFSP.lstat(current).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw new FileSyncError({ reason: "unsafe-path" });
    if (stat && current !== NodePath.join(realRoot, ...parts) && !stat.isDirectory()) {
      throw new FileSyncError({ reason: "unsafe-path" });
    }
  }
  return current;
}

async function readBytes(root: string, relative: string) {
  const target = await safePath(root, relative);
  let handle;
  try {
    handle = await NodeFSP.open(target, "r");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new FileSyncError({ reason: "unsafe-path" });
    if (stat.size > PROJECT_FILE_SYNC_MAX_FILE_BYTES)
      throw new FileSyncError({ reason: "too-large" });
    const bytes = Buffer.alloc(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead > PROJECT_FILE_SYNC_MAX_FILE_BYTES || bytesRead !== stat.size) {
      throw new FileSyncError({ reason: "changed" });
    }
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const make = Effect.gen(function* () {
  const git = yield* VcsDriver.VcsDriver;
  const lock = yield* Semaphore.make(1);
  const scope = yield* Scope.Scope;
  const watches = new Map<string, { dirty: boolean; scannedAt: number; revision: number }>();
  const inventories = new Map<
    string,
    {
      epoch: string;
      seq: number;
      files: Map<string, { stamp: string; hash: string; mtimeMs: number }>;
    }
  >();

  const ignored = Effect.fn("ProjectFileSyncFiles.ignored")(function* (
    root: string,
    relative: string,
  ) {
    if (!portableSyncPath(relative)) return yield* new FileSyncError({ reason: "unsafe-path" });
    const allowed = yield* git
      .filterIgnoredPaths(root, [relative])
      .pipe(Effect.mapError((cause) => new FileSyncError({ reason: "inventory", cause })));
    return allowed.length === 0;
  });

  const read = Effect.fn("ProjectFileSyncFiles.read")(function* (root: string, path: string) {
    if (yield* ignored(root, path)) return { path, contentBase64: null, hash: "skipped" };
    return yield* io(async () => {
      const bytes = await readBytes(root, path);
      return {
        path,
        contentBase64: bytes?.toString("base64") ?? null,
        hash: bytes === null ? null : hash(bytes),
      };
    });
  });

  const changes = Effect.fn("ProjectFileSyncFiles.changes")(function* (
    root: string,
    cursor: ProjectFileSyncCursor | null,
  ) {
    let watched = watches.get(root);
    if (!watched) {
      watched = { dirty: true, scannedAt: 0, revision: 0 };
      watches.set(root, watched);
      const state = watched;
      const watcher = yield* io(async () => {
        try {
          return NodeFS.watch(root, { recursive: true }, (_event, name) => {
            if (name?.split(/[\\/]/).some((part) => [".git", ".t3", "node_modules"].includes(part)))
              return;
            state.dirty = true;
            state.revision++;
          }).on("error", () => {
            state.dirty = true;
            state.revision++;
          });
        } catch {
          return null;
        }
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => watcher?.close()),
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const cached = inventories.get(root);
    if (cached && !watched.dirty && now - watched.scannedAt < 30_000) {
      const full = cursor?.epoch !== cached.epoch || cursor.seq !== cached.seq;
      return {
        cursor: { epoch: cached.epoch, seq: cached.seq },
        full,
        skipped: [...cached.files.values()].filter((file) => file.hash === "skipped").length,
        entries: full
          ? [...cached.files].map(([path, value]) => ({
              path,
              hash: value.hash,
              mtimeMs: value.mtimeMs,
            }))
          : [],
      };
    }
    const revision = watched.revision;
    const listing = yield* git
      .listWorkspaceFiles(root)
      .pipe(Effect.mapError((cause) => new FileSyncError({ reason: "inventory", cause })));
    if (listing.truncated) return yield* new FileSyncError({ reason: "inventory" });
    const allowed = new Set(
      yield* git
        .filterIgnoredPaths(root, listing.paths)
        .pipe(Effect.mapError((cause) => new FileSyncError({ reason: "inventory", cause }))),
    );
    return yield* io(async () => {
      const previous = inventories.get(root);
      const files = new Map<string, { stamp: string; hash: string; mtimeMs: number }>();
      const folded = new Set<string>();
      let skipped = 0;
      for (const relative of listing.paths) {
        if (folded.has(relative.toLowerCase())) throw new FileSyncError({ reason: "inventory" });
        folded.add(relative.toLowerCase());
        if (!allowed.has(relative)) {
          files.set(relative, { stamp: "skipped", hash: "skipped", mtimeMs: 0 });
          skipped++;
          continue;
        }
        const target = await safePath(root, relative);
        const stat = await NodeFSP.lstat(target, { bigint: true }).catch((error: unknown) => {
          if (missing(error)) return null;
          throw error;
        });
        if (!stat) continue;
        if (!stat.isFile()) throw new FileSyncError({ reason: "unsafe-path" });
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        const old = previous?.files.get(relative);
        let digest = old?.stamp === stamp ? old.hash : undefined;
        if (stat.size > PROJECT_FILE_SYNC_MAX_FILE_BYTES) {
          digest = "skipped";
          skipped++;
        }
        if (digest === undefined) {
          const bytes = await readBytes(root, relative);
          if (bytes === null) continue;
          digest = hash(bytes);
        }
        files.set(relative, { stamp, hash: digest, mtimeMs: Number(stat.mtimeMs) });
      }
      const changed =
        !previous ||
        files.size !== previous.files.size ||
        [...files].some(([path, value]) => previous.files.get(path)?.hash !== value.hash);
      const next = {
        epoch: previous?.epoch ?? NodeCrypto.randomUUID(),
        seq: (previous?.seq ?? 0) + (changed ? 1 : 0),
        files,
      };
      inventories.set(root, next);
      watched.dirty = watched.revision !== revision;
      watched.scannedAt = now;
      const full = cursor?.epoch !== next.epoch || cursor.seq !== next.seq;
      return {
        cursor: { epoch: next.epoch, seq: next.seq },
        full,
        skipped,
        entries: full
          ? [...files].map(([path, value]) => ({ path, hash: value.hash, mtimeMs: value.mtimeMs }))
          : [],
      };
    });
  }, lock.withPermits(1));

  const write = Effect.fn("ProjectFileSyncFiles.write")(function* (
    root: string,
    file: ProjectFileSyncWrite,
  ) {
    if (yield* ignored(root, file.path))
      return { path: file.path, applied: false, hash: "skipped" };
    return yield* io(async () => {
      const bytes = file.contentBase64 === null ? null : Buffer.from(file.contentBase64, "base64");
      if (bytes && bytes.length > PROJECT_FILE_SYNC_MAX_FILE_BYTES)
        throw new FileSyncError({ reason: "too-large" });
      const current = await readBytes(root, file.path);
      const currentHash = current === null ? null : hash(current);
      if (currentHash !== file.expectedHash)
        return { path: file.path, applied: false, hash: currentHash };
      const target = await safePath(root, file.path);
      if (bytes === null) {
        if (current !== null) await NodeFSP.unlink(target);
      } else {
        await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
        await safePath(root, file.path);
        const temporary = `${target}.t3-sync-${NodeCrypto.randomUUID()}`;
        try {
          const mode = current === null ? 0o644 : (await NodeFSP.stat(target)).mode;
          await NodeFSP.writeFile(temporary, bytes, { flag: "wx", mode });
          const latest = await readBytes(root, file.path);
          if ((latest === null ? null : hash(latest)) !== file.expectedHash) {
            return { path: file.path, applied: false, hash: latest === null ? null : hash(latest) };
          }
          await NodeFSP.rename(temporary, target);
        } finally {
          await NodeFSP.unlink(temporary).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
        }
      }
      const watched = watches.get(root);
      if (watched) {
        watched.dirty = true;
        watched.revision++;
      }
      return { path: file.path, applied: true, hash: bytes === null ? null : hash(bytes) };
    });
  }, lock.withPermits(1));

  return ProjectFileSyncFiles.of({ changes, read, write });
});

export const layer = Layer.effect(ProjectFileSyncFiles, make);
