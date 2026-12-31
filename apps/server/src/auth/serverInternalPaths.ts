// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** The parts of the check below, for a caller that resolves the server's folders once for many paths. */
export const makeServerInternalPaths = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  return {
    realPath,
    stateDir: config.stateDir,
    secretsDir: config.secretsDir,
    /** All three paths must already be real paths. */
    contains: (dirs: { readonly stateDir: string; readonly secretsDir: string }, file: string) =>
      isWithinRoot(path, file, dirs.secretsDir) ||
      (path.dirname(file) === dirs.stateDir && path.basename(file).includes(".sqlite")) ||
      // macOS does not resolve `/dev/fd/N` to the open file's path.
      isWithinRoot(path, file, "/dev/fd"),
  };
});

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.map(
  makeServerInternalPaths,
  ({ realPath, stateDir, secretsDir, contains }) =>
    Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
      const [file, realStateDir, realSecretsDir] = yield* Effect.all(
        [realPath(filePath), realPath(stateDir), realPath(secretsDir)],
        { concurrency: "unbounded" },
      );
      return contains({ stateDir: realStateDir, secretsDir: realSecretsDir }, file);
    }),
);
