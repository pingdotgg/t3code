// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { VcsProcessSpawnError } from "@t3tools/contracts";

import type * as VcsProcess from "../vcs/VcsProcess.ts";

const isVcsProcessSpawnError = Schema.is(VcsProcessSpawnError);

const isGitSpawnNotFound = (error: unknown): boolean =>
  isVcsProcessSpawnError(error) &&
  PlatformError.isPlatformError(error.cause) &&
  error.cause.reason._tag === "NotFound";

async function nearestExistingDirectory(
  startPath: string,
  path: Path.Path,
  knownExists: boolean,
): Promise<string | undefined> {
  if (knownExists) return startPath;
  let current = startPath;
  for (;;) {
    if (isNetworkPath(current)) return undefined;
    const stat = await NodeFSP.stat(current).catch(() => null);
    if (stat?.isDirectory()) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function nearestGitMarkerAncestor(
  existingDirectory: string,
  path: Path.Path,
): Promise<{ readonly markerRoot: string; readonly insideGitMetadata: boolean } | undefined> {
  let current = existingDirectory;
  for (;;) {
    if (path.basename(current) === ".git") {
      const parent = path.dirname(current);
      if (parent !== current) {
        return { markerRoot: parent, insideGitMetadata: true };
      }
    }
    const dotGit = await NodeFSP.lstat(path.join(current, ".git")).catch(() => null);
    if (dotGit !== null && (dotGit.isDirectory() || dotGit.isFile())) {
      return { markerRoot: current, insideGitMetadata: false };
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function queryGitTopLevel(
  cwd: string,
  markerRoot: string,
  path: Path.Path,
  vcsProcess: VcsProcess.VcsProcess["Service"],
): Effect.Effect<string | undefined> {
  return vcsProcess
    .run({
      operation: "WorkspaceEntries.browseRepositoryRoot",
      command: "git",
      args: ["rev-parse", "--show-toplevel"],
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 2_000,
    })
    .pipe(
      Effect.map((result) => {
        const topLevel = result.stdout.trim();
        return result.exitCode === 0 && topLevel.length > 0 ? path.resolve(topLevel) : undefined;
      }),
      Effect.catch((error) => Effect.succeed(isGitSpawnNotFound(error) ? markerRoot : undefined)),
    );
}

/**
 * Resolves the enclosing Git worktree root for `targetDirectoryPath` (or its nearest existing
 * ancestor when `knownExists` is false). Avoids spawning `git` unless an ancestor holds `.git`.
 */
export const resolveBrowseRepositoryRoot = Effect.fn(
  "WorkspaceEntries.resolveBrowseRepositoryRoot",
)(function* (input: {
  readonly targetDirectoryPath: string;
  readonly knownExists: boolean;
  readonly path: Path.Path;
  readonly vcsProcess: VcsProcess.VcsProcess["Service"];
}): Effect.fn.Return<string | undefined> {
  if (isNetworkPath(input.targetDirectoryPath)) {
    return undefined;
  }
  const existingDirectory = yield* Effect.promise(() =>
    nearestExistingDirectory(input.targetDirectoryPath, input.path, input.knownExists),
  );
  if (existingDirectory === undefined) {
    return undefined;
  }
  const realDirectory = yield* Effect.promise(() =>
    NodeFSP.realpath(existingDirectory).catch(() => existingDirectory),
  );
  if (isNetworkPath(realDirectory)) {
    return undefined;
  }
  const marker = yield* Effect.promise(() => nearestGitMarkerAncestor(realDirectory, input.path));
  if (marker === undefined) {
    return undefined;
  }
  return marker.insideGitMetadata
    ? marker.markerRoot
    : yield* queryGitTopLevel(realDirectory, marker.markerRoot, input.path, input.vcsProcess);
});
