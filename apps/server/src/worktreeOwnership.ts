// @effect-diagnostics nodeBuiltinImport:off -- recovery hashes a short path without a crypto layer.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerConfig from "./config.ts";

const markerName = "t3-worktree-owner";

// Resolve as Git does, following symlinks in the nearest existing ancestor.
export const makeResolveWorktreeLocation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = (target: string): Effect.Effect<string> =>
    fs.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(resolve(parent), (real) => path.join(real, path.basename(target)));
      }),
    );
  return resolve;
});

export const makeWorktreeOwnership = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const resolveLocation = yield* makeResolveWorktreeLocation;

  const recordPath = Effect.fnUntraced(function* (worktreePath: string) {
    const parent = yield* resolveLocation(path.dirname(worktreePath));
    const location = path.join(parent, path.basename(worktreePath));
    const hash = NodeCrypto.createHash("sha256").update(location).digest("hex");
    return path.join(stateDir, "worktree-ownership", hash);
  });
  const read = (worktreePath: string) =>
    recordPath(worktreePath).pipe(
      Effect.flatMap((file) => fs.readFileString(file)),
      Effect.orElseSucceed(() => null),
    );

  return {
    read,
    // The host record survives removal. The matching Git admin marker identifies this checkout
    // even when another worktree later reuses its path or branch.
    record: Effect.fn("WorktreeOwnership.record")(function* (
      worktreePath: string,
      adminDir: string,
      commonDir: string,
    ) {
      const contents = `${commonDir}\0${NodeCrypto.randomUUID()}`;
      yield* fs.writeFileString(path.join(adminDir, markerName), contents);
      yield* writeFileStringAtomically({
        filePath: yield* recordPath(worktreePath),
        contents,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }),
    matches: Effect.fn("WorktreeOwnership.matches")(function* (
      worktreePath: string,
      adminDir: string,
    ) {
      const stored = yield* read(worktreePath);
      if (stored === null) return false;
      return (
        stored ===
        (yield* fs
          .readFileString(path.join(adminDir, markerName))
          .pipe(Effect.orElseSucceed(() => null)))
      );
    }),
  };
});
