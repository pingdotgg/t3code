// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { FilesystemSearchDirectoryEntry } from "@t3tools/contracts";
import { scoreQueryMatch } from "@t3tools/shared/searchRanking";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { type BoundedFsCall, boundedFsCallError } from "./boundedFsCall.ts";

export const DIRECTORY_SEARCH_DEFAULT_LIMIT = 30;
export const DIRECTORY_SEARCH_DEFAULT_MAX_DEPTH = 4;
const MAX_VISITED_DIRS = 500;
/** Wall-clock budget for a whole search, root checks included; callers start it on entry. */
export const DIRECTORY_SEARCH_BUDGET_MILLIS = 1200;
const READ_DIRECTORY_TIMEOUT_MILLIS = 800;
/** Entries read per fs call, so one huge folder still yields to the deadline and interruption. */
const READ_BATCH_SIZE = 64;

// Heavy trees that bury real folders; entered only when the query names them.
const NOISY_DIRECTORY_NAMES = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  ".Trash",
  "Library",
  "Pods",
  "build",
  "dist",
  ".next",
  ".cxx",
  "DerivedData",
  "target",
  ".venv",
  "__pycache__",
]);

const normalizeForMatch = (value: string) => value.normalize("NFC").toLowerCase();

// Same tiers as the client's folder filter, spaced wider because relative paths run long.
function scoreDirectoryMatch(value: string, query: string): number | null {
  return scoreQueryMatch({
    value,
    query,
    exactBase: 0,
    prefixBase: 10_000,
    boundaryBase: 20_000,
    includesBase: 30_000,
    fuzzyBase: 40_000,
    boundaryMarkers: [" ", "-", "_", ".", "/"],
  });
}

interface PendingDirectory {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly depth: number;
}

interface DirectoryMatch {
  readonly entry: FilesystemSearchDirectoryEntry;
  readonly score: number;
  readonly depth: number;
}

const compareMatches = (left: DirectoryMatch, right: DirectoryMatch) =>
  left.score - right.score ||
  left.depth - right.depth ||
  left.entry.relativePath.localeCompare(right.entry.relativePath, undefined, { numeric: true });

/** Keeps `best` sorted and at most `limit` long; returns whether a match was left out. */
function insertBestMatch(best: Array<DirectoryMatch>, match: DirectoryMatch, limit: number) {
  let low = 0;
  let high = best.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const current = best[middle];
    if (current !== undefined && compareMatches(current, match) <= 0) low = middle + 1;
    else high = middle;
  }
  if (low >= limit) return true;
  best.splice(low, 0, match);
  if (best.length <= limit) return false;
  best.pop();
  return true;
}

async function readBatch(dir: NodeFS.Dir) {
  const dirents: Array<NodeFS.Dirent> = [];
  while (dirents.length < READ_BATCH_SIZE) {
    const dirent = await dir.read();
    if (dirent === null) return { dirents, done: true };
    dirents.push(dirent);
  }
  return { dirents, done: false };
}

const closeQuietly = (dir: NodeFS.Dir) => dir.close().catch(() => undefined);

type DirectoryReadResult =
  | { readonly complete: true }
  | { readonly complete: false; readonly error: PlatformError.PlatformError };

// Reads in batches, each its own bounded fs call, until the folder ends or the deadline passes.
const readDirectoryInBatches = Effect.fnUntraced(function* (
  absolutePath: string,
  deadline: number,
  boundedFsCall: BoundedFsCall,
  onBatch: (dirents: ReadonlyArray<NodeFS.Dirent>) => void,
) {
  const callTimeout = Effect.map(Clock.currentTimeMillis, (now) =>
    Math.min(READ_DIRECTORY_TIMEOUT_MILLIS, deadline - now),
  );
  const outOfTime = (method: string): DirectoryReadResult => ({
    complete: false,
    error: boundedFsCallError(method, absolutePath, { status: "busy" }),
  });

  const openTimeout = yield* callTimeout;
  if (openTimeout <= 0) return outOfTime("opendir");
  let opening: Promise<NodeFS.Dir> | undefined;
  const opened = yield* boundedFsCall(() => {
    opening = NodeFSP.opendir(absolutePath, { bufferSize: READ_BATCH_SIZE });
    return opening;
  }, Duration.millis(openTimeout));
  if (opened.status !== "done") {
    // A handle that opens after the timeout must still be closed.
    if (opening !== undefined) void opening.then(closeQuietly, () => undefined);
    return { complete: false, error: boundedFsCallError("opendir", absolutePath, opened) };
  }

  const dir = opened.value;
  // A Dir cannot close while a read is pending, so closing waits for the last batch.
  let lastRead: Promise<unknown> = Promise.resolve();
  return yield* Effect.gen(function* () {
    while (true) {
      const readTimeout = yield* callTimeout;
      if (readTimeout <= 0) return outOfTime("readdir");
      const batch = yield* boundedFsCall(() => {
        const read = readBatch(dir);
        lastRead = read;
        return read;
      }, Duration.millis(readTimeout));
      if (batch.status !== "done") {
        return {
          complete: false,
          error: boundedFsCallError("readdir", absolutePath, batch),
        } satisfies DirectoryReadResult;
      }
      onBatch(batch.value.dirents);
      if (batch.value.done) return { complete: true } satisfies DirectoryReadResult;
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        const close = () => closeQuietly(dir);
        void lastRead.then(close, close);
      }),
    ),
  );
});

// Traced by WorkspaceEntries.searchDirectories. Breadth-first and bounded by count, depth and
// the caller's deadline; symlinks are never followed, so links cannot cycle or lead onto a slow
// share. Fails only when the root itself cannot be read; any other folder that cannot be read in
// time marks the result truncated.
export const searchDirectoryTree = Effect.fnUntraced(function* (input: {
  readonly rootPath: string;
  readonly query: string;
  readonly limit: number;
  readonly maxDepth: number;
  /** Epoch millis, from `Clock.currentTimeMillis`. */
  readonly deadline: number;
  readonly path: Path.Path;
  readonly boundedFsCall: BoundedFsCall;
}): Effect.fn.Return<
  { readonly entries: Array<FilesystemSearchDirectoryEntry>; readonly truncated: boolean },
  PlatformError.PlatformError
> {
  const { rootPath, limit, maxDepth, deadline, path, boundedFsCall } = input;
  const query = normalizeForMatch(input.query.trim().replaceAll("\\", "/")).replace(
    /^\/+|\/+$/g,
    "",
  );
  const querySegments = query.split("/").filter(Boolean);
  const matchesPath = querySegments.length > 1;
  const showHidden = querySegments.some((segment) => segment.startsWith("."));

  const queue: Array<PendingDirectory> = [{ absolutePath: rootPath, relativePath: "", depth: 0 }];
  const best: Array<DirectoryMatch> = [];
  let truncated = false;
  for (let next = 0; next < queue.length; next++) {
    if (next >= MAX_VISITED_DIRS || deadline - (yield* Clock.currentTimeMillis) <= 0) {
      truncated = true;
      break;
    }
    const directory = queue[next];
    if (directory === undefined) break;

    const depth = directory.depth + 1;
    let direntsRead = 0;
    const visit = (dirent: NodeFS.Dirent) => {
      const name = dirent.name;
      if (!dirent.isDirectory() || !name.trim() || (!showHidden && name.startsWith("."))) {
        return;
      }
      const relativePath = directory.relativePath ? `${directory.relativePath}/${name}` : name;
      const absolutePath = path.join(directory.absolutePath, name);
      const score = scoreDirectoryMatch(
        normalizeForMatch(matchesPath ? relativePath : name),
        query,
      );
      if (score !== null) {
        const entry = {
          name,
          fullPath: absolutePath,
          relativePath: relativePath.split("/").join(path.sep),
        };
        if (insertBestMatch(best, { entry, score, depth }, limit)) truncated = true;
      }
      const lowerName = normalizeForMatch(name);
      if (
        NOISY_DIRECTORY_NAMES.has(name) &&
        !querySegments.some((segment) => segment.startsWith(lowerName))
      ) {
        return;
      }
      if (depth >= maxDepth || queue.length >= MAX_VISITED_DIRS) {
        truncated = true;
        return;
      }
      queue.push({ absolutePath, relativePath, depth });
    };
    const read = yield* readDirectoryInBatches(
      directory.absolutePath,
      deadline,
      boundedFsCall,
      (dirents) => {
        direntsRead += dirents.length;
        for (const dirent of dirents) visit(dirent);
      },
    );
    if (read.complete) continue;
    if (next === 0 && direntsRead === 0) return yield* read.error;
    truncated = true;
  }

  return { entries: best.map((match) => match.entry), truncated };
});
