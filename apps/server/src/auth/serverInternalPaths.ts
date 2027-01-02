// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Builds checks that resolve the server's own folders once, for looking up many paths in one go. */
export const makeServerInternalPathBatch = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  const realRoots = Effect.all([realPath(config.stateDir), realPath(config.secretsDir)], {
    concurrency: "unbounded",
  });
  return Effect.map(Effect.cached(realRoots), (roots) =>
    Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
      const [file, [stateDir, secretsDir]] = yield* Effect.all([realPath(filePath), roots], {
        concurrency: "unbounded",
      });
      return (
        isWithinRoot(path, file, secretsDir) ||
        (path.dirname(file) === stateDir && path.basename(file).includes(".sqlite")) ||
        // macOS does not resolve `/dev/fd/N` to the open file's path.
        isWithinRoot(path, file, "/dev/fd")
      );
    }),
  );
});

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.map(
  makeServerInternalPathBatch,
  (batch) => (filePath: string) => Effect.flatMap(batch, (check) => check(filePath)),
);
